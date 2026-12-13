-- A3: the shared starter library. Forward-only. Grows the reviewed catalog
-- from 20 to 50 canonical foods, adds a server-only drawing subject and lets
-- the seed tool read queue state. Nothing here spends or enables paid work.

-- A reviewed visual subject for foods whose key is not drawable by itself,
-- such as a cuisine. Same characters and length as the worker's dish check.
-- Only migrations and operators set it; the classifier and aliases never do.
alter table public.food_catalog
  add column art_subject text
    check (char_length(art_subject) between 1 and 64
           and art_subject ~* '^[a-z0-9]+( [a-z0-9]+)*$');

-- 30 new canonical foods. Cuisines search for restaurants and draw one
-- recognizable dish; dishes draw themselves (NULL subject: the key).
-- A deployed project may already hold a classifier-created row with one of
-- these keys: keep its label, search and artwork, add only the subject.
insert into public.food_catalog (key, label, search, art_subject) values
  ('thai', 'Thai', 'Thai restaurant', 'pad thai'),
  ('chinese', 'Chinese', 'Chinese restaurant', 'egg rolls'),
  ('mexican', 'Mexican', 'Mexican restaurant', 'elote'),
  ('indian', 'Indian', 'Indian restaurant', 'samosas'),
  ('korean', 'Korean', 'Korean restaurant', 'bibimbap'),
  ('dim-sum', 'Dim sum', 'dim sum', 'siu mai'),
  ('chicken-over-rice', 'Chicken over rice', 'chicken over rice', null),
  ('burger', 'Burger', 'burger', null),
  ('chicken-wings', 'Wings', 'chicken wings', null),
  ('pho', 'Pho', 'pho', null),
  ('shawarma', 'Shawarma', 'shawarma', null),
  ('gyro', 'Gyro', 'gyro', null),
  ('soup-dumplings', 'Soup dumplings', 'soup dumplings', null),
  ('banh-mi', 'Banh mi', 'banh mi', null),
  ('knish', 'Knish', 'knish', null),
  ('bialy', 'Bialy', 'bialy', null),
  ('rugelach', 'Rugelach', 'rugelach', null),
  ('egg-cream', 'Egg cream', 'egg cream', null),
  ('matzo-ball-soup', 'Matzo ball soup', 'matzo ball soup', null),
  ('cannoli', 'Cannoli', 'cannoli', null),
  ('italian-ice', 'Italian ice', 'italian ice', null),
  ('empanada', 'Empanada', 'empanada', null),
  ('arepa', 'Arepa', 'arepa', null),
  ('jerk-chicken', 'Jerk chicken', 'jerk chicken', null),
  ('roti', 'Roti', 'roti', null),
  ('dosa', 'Dosa', 'dosa', null),
  ('biryani', 'Biryani', 'biryani', null),
  ('lobster-roll', 'Lobster roll', 'lobster roll', null),
  ('donut', 'Donut', 'donut', null),
  ('bubble-tea', 'Bubble tea', 'bubble tea', null)
on conflict (key) do update set art_subject = excluded.art_subject
  where public.food_catalog.art_subject is null;

-- Curated clear-text aliases, already in the form normalizeName produces
-- (lower case, NFC, single spaces). Every alias names a canonical key only;
-- none can carry a prompt. Reviewed against the 20 original entries: no
-- overlaps, no "bao" (left to the classifier) and no "gyoza" (classifier
-- input that resolves to dumplings through its search term).
create temporary table food_library_aliases (alias text primary key, key text not null);
insert into food_library_aliases (alias, key)
  select alias, key from (
    select key as alias, key from public.food_catalog
    union select lower(label), key from public.food_catalog
    union select lower(search), key from public.food_catalog
  ) derived
  where key in ('thai','chinese','mexican','indian','korean','dim-sum',
    'chicken-over-rice','burger','chicken-wings','pho','shawarma','gyro',
    'soup-dumplings','banh-mi','knish','bialy','rugelach','egg-cream',
    'matzo-ball-soup','cannoli','italian-ice','empanada','arepa','jerk-chicken',
    'roti','dosa','biryani','lobster-roll','donut','bubble-tea')
  union select * from (values
    ('thai food', 'thai'), ('thai cuisine', 'thai'),
    ('chinese food', 'chinese'), ('chinese cuisine', 'chinese'),
    ('chinese takeout', 'chinese'),
    ('mexican food', 'mexican'), ('mexican cuisine', 'mexican'),
    ('indian food', 'indian'), ('indian cuisine', 'indian'),
    ('korean food', 'korean'), ('korean cuisine', 'korean'),
    ('dimsum', 'dim-sum'), ('yum cha', 'dim-sum'),
    ('chicken and rice', 'chicken-over-rice'), ('chicken & rice', 'chicken-over-rice'),
    ('halal chicken over rice', 'chicken-over-rice'),
    ('halal chicken and rice', 'chicken-over-rice'),
    ('burgers', 'burger'), ('hamburger', 'burger'), ('hamburgers', 'burger'),
    ('wing', 'chicken-wings'), ('chicken wing', 'chicken-wings'),
    ('buffalo wings', 'chicken-wings'), ('hot wings', 'chicken-wings'),
    ('phở', 'pho'),
    ('shwarma', 'shawarma'), ('shawerma', 'shawarma'),
    ('gyros', 'gyro'),
    ('soup dumpling', 'soup-dumplings'), ('xiao long bao', 'soup-dumplings'),
    ('xiaolongbao', 'soup-dumplings'), ('xlb', 'soup-dumplings'),
    ('bánh mì', 'banh-mi'), ('bahn mi', 'banh-mi'), ('banh mi sandwich', 'banh-mi'),
    ('knishes', 'knish'),
    ('bialys', 'bialy'),
    ('rugelah', 'rugelach'), ('rugalach', 'rugelach'), ('rugelakh', 'rugelach'),
    ('egg creams', 'egg-cream'), ('chocolate egg cream', 'egg-cream'),
    ('matzah ball soup', 'matzo-ball-soup'), ('matzoh ball soup', 'matzo-ball-soup'),
    ('matza ball soup', 'matzo-ball-soup'),
    ('cannolo', 'cannoli'), ('cannolis', 'cannoli'),
    ('italian ices', 'italian-ice'), ('ices', 'italian-ice'), ('water ice', 'italian-ice'),
    ('empanadas', 'empanada'),
    ('arepas', 'arepa'),
    ('jamaican jerk chicken', 'jerk-chicken'),
    ('rotis', 'roti'), ('trini roti', 'roti'),
    ('dosas', 'dosa'), ('dosai', 'dosa'),
    ('biriyani', 'biryani'), ('biriani', 'biryani'), ('briyani', 'biryani'),
    ('lobster rolls', 'lobster-roll'),
    ('donuts', 'donut'), ('doughnut', 'donut'), ('doughnuts', 'donut'),
    ('boba', 'bubble-tea'), ('boba tea', 'bubble-tea'), ('bubble teas', 'bubble-tea')
  ) extra(alias, key);

insert into public.food_aliases (alias, key)
  select alias, key from food_library_aliases
  on conflict (alias) do nothing;
-- A curated name already registered to another food stops the migration for a
-- person to resolve. Registered keys are never silently remapped.
do $$
declare
  clash text;
begin
  select string_agg(format('%s -> %s (registered %s)', c.alias, c.key, a.key), ', ')
    into clash
    from food_library_aliases c join public.food_aliases a using (alias)
    where a.key <> c.key;
  if clash is not null then
    raise exception 'Curated alias conflict: %', clash;
  end if;
end;
$$;
drop table food_library_aliases;

-- The claim now carries the reviewed subject (NULL: the worker uses the key).
-- Otherwise identical to 20261213040000_food_art_budget.sql.
create or replace function public.food_art_claim() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  cfg public.food_art_settings;
  job public.food_art_jobs;
  ts timestamptz;
  today date;
  this_month date;
begin
  select * into strict cfg from public.food_art_settings where id = 1 for update;
  ts := clock_timestamp();
  today := (ts at time zone 'UTC')::date;
  this_month := date_trunc('month', ts at time zone 'UTC')::date;
  delete from public.food_art_usage where day < today;
  -- A timed-out worker cannot leave a job stuck or resurrect a terminal failure.
  update public.food_art_jobs
    set status = case when attempt >= 2 then 'fallback' else 'queued' end,
        lease = null, lease_until = null, available_at = ts
    where status = 'processing' and lease_until <= ts;
  if cfg.art_daily_limit = 0 or exists (
    select from public.food_art_usage where day = today and requester = ''
      and art >= cfg.art_daily_limit
  ) or (cfg.art_monthly_limit is not null and exists (
    select from public.food_art_monthly where month = this_month
      and art >= cfg.art_monthly_limit
  )) then
    return null;
  end if;
  select * into job from public.food_art_jobs
    where status = 'queued' and available_at <= ts
    order by available_at, key limit 1 for update skip locked;
  if not found then return null; end if;

  -- Every claim spends a unit, even after a timeout or a retryable failure.
  insert into public.food_art_usage (day, requester, art) values (today, '', 1)
    on conflict (day, requester) do update set art = food_art_usage.art + 1;
  insert into public.food_art_monthly (month, art) values (this_month, 1)
    on conflict (month) do update set art = food_art_monthly.art + 1;
  update public.food_art_jobs
    set status = 'processing', lease = gen_random_uuid(), lease_until = ts + interval '5 minutes',
        attempt = attempt + 1, version = cfg.version
    where key = job.key returning * into job;
  return jsonb_build_object('key', job.key, 'lease', job.lease, 'attempt', job.attempt,
                            'prompt', cfg.prompt, 'version', job.version,
                            'subject', (select art_subject from public.food_catalog
                                        where key = job.key));
end;
$$;

-- Read-only state for the seed tool's dry run and resume. Catalog membership,
-- overrides and job status per key, plus today's and this month's room.
create function public.food_library_state(p_keys text[]) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  ts timestamptz := clock_timestamp();
  today date := (ts at time zone 'UTC')::date;
  this_month date := date_trunc('month', ts at time zone 'UTC')::date;
begin
  if p_keys is null or cardinality(p_keys) > 200 then
    raise exception 'invalid keys';
  end if;
  return jsonb_build_object(
    'foods', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'key', k.key,
        'catalog', f.key is not null,
        'override', f.artwork is not null,
        'status', coalesce(j.status, 'none'),
        'attempt', coalesce(j.attempt, 0)) order by k.ord), '[]'::jsonb)
      from unnest(p_keys) with ordinality k(key, ord)
      left join public.food_catalog f on f.key = k.key
      left join public.food_art_jobs j on j.key = k.key),
    'limits', (
      select jsonb_build_object('art_daily', art_daily_limit, 'art_monthly', art_monthly_limit,
        'editorial_daily', editorial_daily_limit, 'editorial_monthly', editorial_monthly_limit)
      from public.food_art_settings where id = 1),
    'used', jsonb_build_object(
      'art_today', coalesce((select art from public.food_art_usage
        where day = today and requester = ''), 0),
      'editorial_today', coalesce((select editorial from public.food_art_usage
        where day = today and requester = ''), 0),
      'art_month', coalesce((select art from public.food_art_monthly where month = this_month), 0),
      'editorial_month', coalesce((select editorial from public.food_art_monthly
        where month = this_month), 0),
      'queued', (select count(*) from public.food_art_jobs where status = 'queued')));
end;
$$;
revoke execute on function public.food_library_state(text[])
  from public, anon, authenticated, service_role;
grant execute on function public.food_library_state(text[]) to service_role;
