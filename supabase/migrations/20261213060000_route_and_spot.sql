-- G3 and P2 (docs/lower-costs/google.md, docs/lower-costs/phone.md).
--
-- walk_route: directions-proxy v2, one walking route per selection that also
-- feeds the map tile through a signed token. New apps depend on it, so it
-- starts on, on the `directions` SKU legacy routes already observe. It is not
-- a legacy operation in code: it fails closed if the guard is unreachable.
--
-- places_details_ids: Place Details Essentials IDs Only (free). spot-proxy
-- uses it only to refresh a saved spot's ID before the paid Details call.
-- Counted for abuse limits like every other call. It is reachable only
-- through spot_details, which stays off.
--
-- route_preview, spot_find and spot_details stay off until the owner turns
-- them on (supabase/GOOGLE_BUDGET.md).

-- Both SKU check constraints are column constraints with generated names.
-- Find them by column instead of assuming a name, then recreate both with
-- the same definition so the meter and the guard accept exactly one set.
do $$
declare
  c record;
  dropped integer := 0;
begin
  for c in
    select con.conrelid::regclass as tbl, con.conname
    from pg_constraint con
    join pg_attribute att
      on att.attrelid = con.conrelid and att.attname = 'sku'
    where con.contype = 'c'
      and con.conrelid in ('public.google_usage_daily'::regclass,
                           'public.google_budget_skus'::regclass)
      and con.conkey = array[att.attnum]
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
    dropped := dropped + 1;
  end loop;
  if dropped <> 2 then
    raise exception 'expected 2 SKU check constraints, found %', dropped;
  end if;
end;
$$;

alter table public.google_usage_daily add constraint google_usage_daily_sku_check
  check (sku in (
    'places_text_enterprise_atmosphere', 'places_nearby_enterprise_atmosphere',
    'places_text_enterprise', 'places_nearby_enterprise', 'places_text_pro',
    'places_text_ids', 'places_details_enterprise_atmosphere',
    'places_details_enterprise', 'places_details_essentials',
    'places_details_ids', 'places_autocomplete', 'directions',
    'compute_routes_essentials', 'static_maps'));

alter table public.google_budget_skus add constraint google_budget_skus_sku_check
  check (sku in (
    'places_text_enterprise_atmosphere', 'places_nearby_enterprise_atmosphere',
    'places_text_enterprise', 'places_nearby_enterprise', 'places_text_pro',
    'places_text_ids', 'places_details_enterprise_atmosphere',
    'places_details_enterprise', 'places_details_essentials',
    'places_details_ids', 'places_autocomplete', 'directions',
    'compute_routes_essentials', 'static_maps'));

insert into public.google_budget_skus (sku, mode) values ('places_details_ids', 'observe');

insert into public.google_budget_operations (operation, enabled) values ('walk_route', true);
