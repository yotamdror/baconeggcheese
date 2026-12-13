-- The 50-food starter library, art_subject and editorial seeding. Run as
-- postgres on an isolated local database after every migration. Rolls back.
begin;
set local plpgsql.check_asserts = on;
truncate public.food_art_jobs, public.food_art_usage, public.food_art_monthly;

-- Privileges: the catalog stays server-only and read-only to the service role.
do $$
declare
  client text;
begin
  foreach client in array array['anon', 'authenticated', 'service_role'] loop
    assert has_function_privilege(client, 'public.food_library_state(text[])', 'execute')
      = (client = 'service_role');
    assert has_table_privilege(client, 'public.food_catalog', 'select') = (client = 'service_role');
    assert not has_table_privilege(client, 'public.food_catalog', 'insert, update, delete');
    assert not has_column_privilege(client, 'public.food_catalog', 'art_subject', 'update');
  end loop;
end;
$$;

-- 50 canonical foods: the 20 originals unchanged plus 30 reviewed additions.
do $$
declare
  added text[] := array['thai','chinese','mexican','indian','korean','dim-sum',
    'chicken-over-rice','burger','chicken-wings','pho','shawarma','gyro',
    'soup-dumplings','banh-mi','knish','bialy','rugelach','egg-cream',
    'matzo-ball-soup','cannoli','italian-ice','empanada','arepa','jerk-chicken',
    'roti','dosa','biryani','lobster-roll','donut','bubble-tea'];
begin
  assert (select count(*) from public.food_catalog) = 50;
  assert cardinality(added) = 30;
  assert (select count(*) from public.food_catalog where key = any(added)) = 30;
  assert (select count(*) from public.food_catalog
          where key in ('bec','bagel','pizza') and artwork is null and art_subject is null
            and (key, label, search) in (('bec','BEC','bacon egg and cheese'),
                                         ('bagel','Bagel','bagel'), ('pizza','Pizza','pizza'))) = 3;
  assert (select artwork from public.food_catalog where key = 'dumplings')
    = 'v1/dumplings/approved.png';
  -- Only the reviewed additions carry a subject: cuisines and dim sum.
  assert (select array_agg(key || '=' || art_subject order by key) from public.food_catalog
          where art_subject is not null)
    = array['chinese=egg rolls','dim-sum=siu mai','indian=samosas','korean=bibimbap',
            'mexican=elote','thai=pad thai'];
  assert (select label = 'Thai' and search = 'Thai restaurant' and art_subject = 'pad thai'
            and artwork is null from public.food_catalog where key = 'thai');
end;
$$;

-- Every clear-text alias is already in normalizeName form and names a key.
do $$
begin
  assert not exists (
    select from public.food_aliases
    where alias !~ '^h:[0-9a-f]{64}$' and not (
      alias = lower(alias) and alias = normalize(alias, NFC) and alias = btrim(alias)
      and alias !~ '  ' and char_length(alias) <= 64
      and alias ~ '^[[:alpha:][:digit:]][[:alpha:][:digit:] ''&-]*$' and alias !~ '[&-]$'
    )
  ), 'alias not in normalized form';
end;
$$;

set local role service_role;
do $$
declare
  pair text[];
  digest text := repeat('e', 64);
begin
  -- By label (as the phone sends it after normalization) and by curated alias.
  foreach pair slice 1 in array array[
    ['thai', 'thai'], ['thai food', 'thai'], ['thai restaurant', 'thai'],
    ['chinese', 'chinese'], ['chinese takeout', 'chinese'],
    ['mexican', 'mexican'], ['mexican food', 'mexican'],
    ['indian', 'indian'], ['indian food', 'indian'],
    ['korean', 'korean'], ['korean food', 'korean'],
    ['dim sum', 'dim-sum'], ['dimsum', 'dim-sum'],
    ['chicken over rice', 'chicken-over-rice'], ['chicken & rice', 'chicken-over-rice'],
    ['burger', 'burger'], ['hamburger', 'burger'],
    ['wings', 'chicken-wings'], ['buffalo wings', 'chicken-wings'],
    ['pho', 'pho'], ['phở', 'pho'],
    ['shawarma', 'shawarma'], ['shwarma', 'shawarma'],
    ['gyro', 'gyro'], ['gyros', 'gyro'],
    ['soup dumplings', 'soup-dumplings'], ['xiao long bao', 'soup-dumplings'],
    ['banh mi', 'banh-mi'], ['bánh mì', 'banh-mi'],
    ['knish', 'knish'], ['knishes', 'knish'],
    ['bialy', 'bialy'], ['bialys', 'bialy'],
    ['rugelach', 'rugelach'], ['rugalach', 'rugelach'],
    ['egg cream', 'egg-cream'], ['egg creams', 'egg-cream'],
    ['matzo ball soup', 'matzo-ball-soup'], ['matzah ball soup', 'matzo-ball-soup'],
    ['cannoli', 'cannoli'], ['cannolo', 'cannoli'],
    ['italian ice', 'italian-ice'], ['ices', 'italian-ice'],
    ['empanada', 'empanada'], ['empanadas', 'empanada'],
    ['arepa', 'arepa'], ['arepas', 'arepa'],
    ['jerk chicken', 'jerk-chicken'], ['jamaican jerk chicken', 'jerk-chicken'],
    ['roti', 'roti'], ['rotis', 'roti'],
    ['dosa', 'dosa'], ['dosas', 'dosa'],
    ['biryani', 'biryani'], ['biriyani', 'biryani'],
    ['lobster roll', 'lobster-roll'], ['lobster rolls', 'lobster-roll'],
    ['donut', 'donut'], ['doughnut', 'donut'],
    ['bubble tea', 'bubble-tea'], ['boba', 'bubble-tea']
  ] loop
    assert public.food_by_name(pair[1], digest)->>'key' = pair[2], pair[1];
  end loop;

  -- Earlier behaviour is preserved: bao is unregistered, gyoza resolves to
  -- dumplings through its search term, and existing aliases are untouched.
  assert public.food_by_name('bao', digest) is null;
  assert public.food_by_name('bao buns', digest) is null;
  assert public.food_by_name('dumplings', digest)->>'key' = 'dumplings';
  assert public.food_by_name('chop cheese', digest)->>'key' = 'chopped-cheese';
  assert public.food_register(repeat('f', 64), 'gyoza', 'Gyoza', 'dumplings')->>'key'
    = 'dumplings';
  assert not exists (select from public.food_catalog where key = 'gyoza');

  -- A classifier registration never carries a drawing subject.
  assert public.food_register(repeat('9', 64), 'bao', 'Bao', 'bao')->>'art_subject' is null;
end;
$$;
reset role;

-- The subject is validated like the worker's dish check.
do $$
declare
  bad text;
begin
  foreach bad in array array['pad thai!', ' pad thai', 'pad  thai', 'pad-thai',
                             'ignore\nthe style', repeat('a', 65), ''] loop
    begin
      update public.food_catalog set art_subject = bad where key = 'thai';
      assert false, 'accepted ' || bad;
    exception when check_violation then
      null;
    end;
  end loop;
  update public.food_catalog set art_subject = 'Pad Thai' where key = 'thai';
  update public.food_catalog set art_subject = 'pad thai' where key = 'thai';
end;
$$;

-- Editorial seeding reaches the worker with the reviewed subject; aliases and
-- dishes without a subject leave the worker to use the key.
update public.food_art_settings set art_daily_limit = 5, art_per_requester = 1,
  editorial_daily_limit = 5, editorial_monthly_limit = 46;
set local role service_role;
do $$
declare
  job jsonb;
  state jsonb;
begin
  assert public.food_art_request_editorial('thai food')->>'status' = 'ineligible', 'alias';
  assert public.food_art_request_editorial('thai')->>'status' = 'queued';
  assert public.food_art_request_editorial('soup-dumplings')->>'status' = 'queued';
  for i in 1..2 loop
    job := public.food_art_claim();
    if job->>'key' = 'thai' then
      assert job->>'subject' = 'pad thai';
      assert public.food_art_finish('thai', (job->>'lease')::uuid,
        format('v%s/thai/%s.png', job->>'version', job->>'lease'), false);
    else
      assert job->>'key' = 'soup-dumplings' and job->'subject' = 'null'::jsonb;
    end if;
  end loop;

  state := public.food_library_state(array['thai', 'soup-dumplings', 'ramen', 'bao-bun']);
  assert state->'foods' = jsonb_build_array(
    jsonb_build_object('key','thai','catalog',true,'override',false,'status','ready','attempt',1),
    jsonb_build_object('key','soup-dumplings','catalog',true,'override',false,
                       'status','processing','attempt',1),
    jsonb_build_object('key','ramen','catalog',true,'override',false,'status','none','attempt',0),
    jsonb_build_object('key','bao-bun','catalog',false,'override',false,'status','none',
                       'attempt',0));
  assert state->'limits' = '{"art_daily":5,"art_monthly":null,"editorial_daily":5,
                             "editorial_monthly":46}'::jsonb;
  assert state->'used' = '{"art_today":2,"editorial_today":2,"art_month":2,
                           "editorial_month":2,"queued":0}'::jsonb;
  begin
    perform public.food_library_state(array_fill('ramen'::text, array[201]));
    assert false, 'unbounded state read';
  exception when raise_exception then
    null;
  end;
end;
$$;
reset role;

-- An editorial override (the staging proof for Thai) wins over the queue and
-- is skipped by seeding. The catalog returns it to the handler unchanged.
update public.food_catalog set artwork = 'v1/korean/approved.png' where key = 'korean';
set local role service_role;
do $$
begin
  assert public.food_by_name('korean food', repeat('e', 64))->>'artwork'
    = 'v1/korean/approved.png';
  assert public.food_art_request_editorial('korean')->>'status' = 'ineligible';
end;
$$;
reset role;

-- Replaying the reviewed manifest never duplicates a job or a charge.
truncate public.food_art_jobs, public.food_art_usage, public.food_art_monthly;
set local role service_role;
do $$
declare
  manifest text[] := array['bec','bagel','pizza','dumplings','ramen','chopped-cheese',
    'hot-dog','taco','pastrami-on-rye','black-and-white-cookie','cheesecake','croissant',
    'sushi','falafel','pretzel','burrito','fried-chicken','pancakes','penne-alla-vodka',
    'soft-serve','thai','chinese','mexican','indian','korean','chicken-over-rice','burger',
    'chicken-wings','pho','shawarma','gyro','dim-sum','soup-dumplings','banh-mi','knish',
    'bialy','rugelach','egg-cream','matzo-ball-soup','cannoli','italian-ice','empanada',
    'arepa','jerk-chicken','roti','dosa','biryani','lobster-roll','donut','bubble-tea'];
  item text;
  pass integer;
  statuses text[];
begin
  assert (select count(*) from public.food_catalog f where f.key = any(manifest)) = 50;
  for pass in 1..2 loop
    statuses := array[]::text[];
    foreach item in array manifest loop
      statuses := statuses || (public.food_art_request_editorial(item)->>'status');
    end loop;
    -- bec, bagel, pizza, dumplings and the Korean override are ineligible.
    assert (select count(*) from unnest(statuses) s where s = 'ineligible') = 5;
    assert (select count(*) from unnest(statuses) s where s = 'queued') = 5, pass::text;
    assert statuses[5:9] = array['queued','queued','queued','queued','queued'];
  end loop;
end;
$$;
reset role;
do $$ begin
  assert (select count(*) from public.food_art_jobs) = 5;
  assert (select editorial from public.food_art_usage where requester = '') = 5;
  assert (select editorial from public.food_art_monthly) = 5;
end $$;
rollback;
