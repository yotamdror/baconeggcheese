-- Only the Edge Functions can register or look up a food. No location fields.
create table public.food_catalog (
  key text primary key check (octet_length(key) <= 64 and key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  label text not null check (char_length(label) between 1 and 64),
  search text not null check (char_length(search) between 1 and 64),
  -- Optional editorial override. NULL lets the queue handle artwork.
  artwork text check (artwork ~ '^v[0-9]+/[a-z0-9-]+/[a-z0-9-]+\.png$')
);

create table public.food_aliases (
  alias text primary key check (char_length(alias) between 1 and 72),
  key text not null references public.food_catalog(key) on delete cascade
);
alter table public.food_catalog enable row level security;
alter table public.food_aliases enable row level security;
revoke all on public.food_catalog, public.food_aliases from public, anon, authenticated, service_role;
grant select on public.food_catalog, public.food_aliases to service_role;

insert into public.food_catalog(key,label,search) values
  ('bec','BEC','bacon egg and cheese'),
  ('bagel','Bagel','bagel'),
  ('pizza','Pizza','pizza'),
  ('dumplings','Dumplings','dumplings'),
  ('chopped-cheese','Chopped cheese','chopped cheese'),
  ('croissant','Croissant','croissant'),
  ('taco','Taco','taco'),
  ('sushi','Sushi','sushi'),
  ('ramen','Ramen','ramen'),
  ('hot-dog','Hot dog','hot dog'),
  ('cheesecake','Cheesecake','cheesecake'),
  ('falafel','Falafel','falafel'),
  ('pretzel','Pretzel','pretzel'),
  ('burrito','Burrito','burrito'),
  ('fried-chicken','Fried chicken','fried chicken'),
  ('pancakes','Pancakes','pancakes'),
  ('penne-alla-vodka','Penne alla vodka','penne alla vodka'),
  ('black-and-white-cookie','Black and white cookie','black and white cookie'),
  ('pastrami-on-rye','Pastrami on rye','pastrami on rye'),
  ('soft-serve','Soft serve','soft serve');

update public.food_catalog set artwork='v1/dumplings/approved.png' where key='dumplings';

-- Clear-text aliases are curated only. User aliases are stored as keyed digests.
insert into public.food_aliases(alias,key)
  select lower(label),key from public.food_catalog
  union select key,key from public.food_catalog
  union select search,key from public.food_catalog;

insert into public.food_aliases(alias,key) values
  ('bacon egg & cheese','bec'), ('bagels','bagel'), ('pizza slice','pizza'),
  ('dumpling','dumplings'), ('chop cheese','chopped-cheese'),
  ('chopped cheese sandwich','chopped-cheese'), ('tacos','taco'),
  ('hot dogs','hot-dog'), ('croissants','croissant'), ('burritos','burrito'),
  ('pretzels','pretzel'), ('pancake','pancakes'), ('black & white cookie','black-and-white-cookie');

create function public.food_by_name(p_name text, p_digest text)
returns jsonb language sql stable security invoker set search_path='' as $$
  select to_jsonb(f) from public.food_aliases a join public.food_catalog f using (key)
    where a.alias in (p_name, 'h:' || p_digest)
    order by (a.alias=p_name) desc limit 1;
$$;

-- Resolve collisions by retaining the first validated canonical entry. Never let
-- an input overwrite an existing search, display label or editorial illustration.
create function public.food_register(p_digest text, p_key text, p_label text, p_search text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  canonical text;
begin
  if p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid digest';
  end if;
  -- Concurrent misses for the same input may finish in either order.
  perform pg_advisory_xact_lock(hashtextextended(p_digest,0));
  select key into canonical from public.food_aliases where alias='h:' || p_digest;
  if canonical is null then
    select key into canonical from public.food_aliases where alias=p_search;
    if canonical is null then
      canonical := p_key;
      insert into public.food_catalog(key,label,search) values(p_key,p_label,p_search)
        on conflict (key) do nothing;
    end if;
    insert into public.food_aliases(alias,key) values('h:' || p_digest,canonical);
  end if;
  return (select to_jsonb(f) from public.food_catalog f where key=canonical);
end;
$$;
revoke execute on function public.food_by_name(text,text), public.food_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.food_by_name(text,text), public.food_register(text,text,text,text)
  to service_role;

-- Public reads by URL only. The service role uploads reviewed images.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('food-art','food-art',true,6291456,array['image/png']),
       ('food-art-references','food-art-references',false,6291456,array['image/png']);
