-- Meter, monthly ceilings and editorial allocation. Run as postgres on an
-- isolated local database after every migration. Everything rolls back.
begin;
set local plpgsql.check_asserts = on;
truncate public.food_art_jobs, public.food_art_usage, public.food_art_meter;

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
  end loop;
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
rollback;
