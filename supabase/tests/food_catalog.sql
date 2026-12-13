-- Run after the catalog migration on an isolated local database.
begin;
set local plpgsql.check_asserts = on;

do $$
declare
  client text;
  relation text;
begin
  foreach relation in array array['public.food_catalog', 'public.food_aliases'] loop
    assert (select relrowsecurity from pg_class where oid = relation::regclass);
    foreach client in array array['anon', 'authenticated', 'service_role'] loop
      assert not has_table_privilege(client, relation, 'insert, update, delete, truncate');
      assert has_table_privilege(client, relation, 'select') = (client = 'service_role');
    end loop;
  end loop;
  foreach client in array array['anon', 'authenticated', 'service_role'] loop
    assert has_function_privilege(client, 'public.food_by_name(text,text)', 'execute')
           = (client = 'service_role');
    assert has_function_privilege(client, 'public.food_register(text,text,text,text)', 'execute')
           = (client = 'service_role');
  end loop;
  assert (select public and allowed_mime_types = array['image/png']
          from storage.buckets where id = 'food-art');
  assert (select not public and allowed_mime_types = array['image/png']
          from storage.buckets where id = 'food-art-references');
end;
$$;

set local role service_role;
do $$
declare
  digest_a text := repeat('a',64);
  digest_b text := repeat('b',64);
  digest_c text := repeat('c',64);
  canonical jsonb;
  dumplings jsonb;
begin
  assert public.food_by_name('bacon egg & cheese', digest_a)->>'key' = 'bec';
  assert public.food_by_name('chop cheese', digest_a)->>'key' = 'chopped-cheese';
  assert public.food_by_name('tacos', digest_a)->>'key' = 'taco';
  dumplings := public.food_by_name('dumpling', digest_a);
  assert dumplings->>'artwork' = 'v1/dumplings/approved.png';
  assert public.food_by_name('bao', digest_a) is null;

  -- Exercise both collision paths. For simultaneous replies, either may
  -- win, but the second reply must return the winner's entire record.
  canonical := public.food_register(digest_a, 'bao', 'Bao', 'bao');
  assert canonical->>'key' = 'bao' and canonical->>'label' = 'Bao';
  assert public.food_register(digest_a, 'bao-bun', 'Bao bun', 'bao bun') = canonical;
  assert not exists (select from public.food_catalog where key = 'bao-bun');
  assert public.food_register(digest_b, 'bao', 'Another label', 'another search') = canonical;
  assert public.food_by_name('bao buns', digest_b) = canonical;
  assert (select count(*) = 2 and bool_and(alias ~ '^h:[a-f0-9]{64}$')
          from public.food_aliases where key = 'bao');

  -- Curated names win over both generated aliases and proposed new keys.
  assert public.food_by_name('dumplings', digest_a) = dumplings;
  assert public.food_register(digest_c, 'gyoza', 'Gyoza', 'dumplings') = dumplings;
  assert public.food_by_name('gyoza', digest_c) = dumplings;
  assert not exists (select from public.food_catalog where key = 'gyoza');

  begin
    perform public.food_register('bad digest', 'ramen', 'Ramen', 'ramen');
    assert false, 'invalid digest accepted';
  exception when raise_exception then
    assert sqlerrm = 'invalid digest';
  end;
  begin
    perform public.food_register(repeat('d',64), '../bad-path', 'Bad path', 'bad path');
    assert false, 'unsafe key accepted';
  exception when check_violation then
    null;
  end;
end;
$$;
rollback;
