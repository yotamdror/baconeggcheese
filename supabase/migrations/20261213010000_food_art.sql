-- One durable job per canonical dish. Dispatch and generation are opt-in.
-- Only the server can invoke these RPCs. The phone never writes jobs or quotas.
create table public.food_art_settings (
  id smallint primary key default 1 check (id = 1),
  art_daily_limit integer not null default 0 check (art_daily_limit >= 0),
  art_per_requester integer not null default 0 check (art_per_requester >= 0),
  resolve_daily_limit integer not null default 0 check (resolve_daily_limit >= 0),
  resolve_per_requester integer not null default 0 check (resolve_per_requester >= 0),
  version integer not null default 1 check (version > 0),
  prompt text not null check (length(trim(prompt)) between 1 and 4000)
);

insert into public.food_art_settings (prompt) values ($prompt$
Draw the food in the same hand as the four references, especially the first
(dumplings). Use them for style only. A fast, awkward little New York deli
menu sketch. Simple, few details. Crooked broken dark brown pen lines with
uneven weight. Big splotches and skips of broad flat marker or dry crayon,
some outside the ink. Leave wide opaque creamy paper-white areas inside
the food. Lopsided, appetizing proportions. Avoid fine details, even texture,
smooth shading and vector curves. Two loose graphite swishes just underneath.
No lettering, faces, logos, props, utensils, plates, borders, shadows, white
contour or decorative splatter. Transparent outside the food and underline.
$prompt$);

-- A prompt edit affects future claims, including retries. Existing illustrations
-- and in-flight uploads retain their original version and immutable path.
create function public.food_art_next_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.prompt is distinct from old.prompt then
    new.version := old.version + 1;
  end if;
  return new;
end;
$$;
create trigger food_art_version before update on public.food_art_settings
  for each row execute function public.food_art_next_version();

create table public.food_art_jobs (
  key text primary key check (octet_length(key) <= 64 and key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  status text not null default 'queued' check (status in ('queued','processing','ready','fallback')),
  available_at timestamptz not null default clock_timestamp(),
  attempt smallint not null default 0 check (attempt between 0 and 2),
  lease uuid,
  lease_until timestamptz,
  version integer,
  path text,
  check ((status = 'ready') = (path is not null)),
  check ((status = 'processing') = (lease is not null)),
  check ((lease is null) = (lease_until is null))
);
create index food_art_pending on public.food_art_jobs (available_at)
  where status in ('queued','processing');

-- Empty requester is the daily global counter. Other rows hold only an
-- opaque digest from the Edge Function. No addresses or search text.
create table public.food_art_usage (
  day date not null,
  requester text not null check (octet_length(requester) <= 128),
  art integer not null default 0,
  resolves integer not null default 0,
  primary key (day, requester)
);

alter table public.food_art_settings enable row level security;
alter table public.food_art_jobs enable row level security;
alter table public.food_art_usage enable row level security;
revoke all on public.food_art_settings, public.food_art_jobs, public.food_art_usage
  from public, anon, authenticated, service_role;

-- Serialize budget decisions on the single settings row. No transaction
-- holds a lock across a paid API call. Polling and cache hits skip this lock.
create function public.food_resolve_reserve(p_requester text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  cfg public.food_art_settings;
  today date;
begin
  select * into strict cfg from public.food_art_settings where id = 1 for update;
  today := (clock_timestamp() at time zone 'UTC')::date;
  delete from public.food_art_usage where day < today;
  if p_requester is null or octet_length(p_requester) not between 1 and 128
      or cfg.resolve_daily_limit = 0 or cfg.resolve_per_requester = 0
      or exists (select from public.food_art_usage where day = today and
        ((requester = '' and resolves >= cfg.resolve_daily_limit) or
         (requester = p_requester and resolves >= cfg.resolve_per_requester))) then
    return false;
  end if;
  insert into public.food_art_usage (day, requester, resolves)
    values (today, '', 1), (today, p_requester, 1)
    on conflict (day, requester) do update set resolves = food_art_usage.resolves + 1;
  return true;
end;
$$;

create function public.food_art_status(p_key text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object('status', status, 'path', path)
     from public.food_art_jobs where key = p_key),
    '{"status":"fallback","path":null}'::jsonb
  );
$$;

create function public.food_art_request(p_key text, p_requester text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  cfg public.food_art_settings;
  today date;
  used integer;
begin
  if exists (select from public.food_art_jobs where key = p_key) then
    return public.food_art_status(p_key);
  end if;
  select * into strict cfg from public.food_art_settings where id = 1 for update;
  -- Another requester could have created the job while we waited.
  if exists (select from public.food_art_jobs where key = p_key) then
    return public.food_art_status(p_key);
  end if;
  today := (clock_timestamp() at time zone 'UTC')::date;
  delete from public.food_art_usage where day < today;
  select art into used from public.food_art_usage where day = today and requester = '';
  if p_requester is null or octet_length(p_requester) not between 1 and 128
      or cfg.art_per_requester = 0
      or coalesce(used, 0) + (select count(*) from public.food_art_jobs where status = 'queued')
         >= cfg.art_daily_limit
      or exists (select from public.food_art_usage where day = today
                 and requester = p_requester and art >= cfg.art_per_requester) then
    return '{"status":"limited","path":null}'::jsonb;
  end if;
  insert into public.food_art_jobs (key) values (p_key);
  insert into public.food_art_usage (day, requester, art) values (today, p_requester, 1)
    on conflict (day, requester) do update set art = food_art_usage.art + 1;
  return public.food_art_status(p_key);
end;
$$;

create function public.food_art_claim() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  cfg public.food_art_settings;
  job public.food_art_jobs;
  ts timestamptz;
  today date;
begin
  select * into strict cfg from public.food_art_settings where id = 1 for update;
  ts := clock_timestamp();
  today := (ts at time zone 'UTC')::date;
  delete from public.food_art_usage where day < today;
  -- A timed-out worker cannot leave a job stuck or resurrect a terminal failure.
  update public.food_art_jobs
    set status = case when attempt >= 2 then 'fallback' else 'queued' end,
        lease = null, lease_until = null, available_at = ts
    where status = 'processing' and lease_until <= ts;
  if cfg.art_daily_limit = 0 or exists (
    select from public.food_art_usage where day = today and requester = ''
      and art >= cfg.art_daily_limit
  ) then
    return null;
  end if;
  select * into job from public.food_art_jobs
    where status = 'queued' and available_at <= ts
    order by available_at, key limit 1 for update skip locked;
  if not found then return null; end if;

  -- Every claim spends a unit, even after a timeout or a retryable failure.
  insert into public.food_art_usage (day, requester, art) values (today, '', 1)
    on conflict (day, requester) do update set art = food_art_usage.art + 1;
  update public.food_art_jobs
    set status = 'processing', lease = gen_random_uuid(), lease_until = ts + interval '5 minutes',
        attempt = attempt + 1, version = cfg.version
    where key = job.key returning * into job;
  return jsonb_build_object('key', job.key, 'lease', job.lease, 'attempt', job.attempt,
                            'prompt', cfg.prompt, 'version', job.version);
end;
$$;

create function public.food_art_finish(p_key text, p_lease uuid, p_path text, p_retry boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.food_art_jobs
     set status = case when p_path is not null then 'ready'
                       when p_retry and attempt < 2 then 'queued'
                       else 'fallback' end,
         path = p_path, lease = null, lease_until = null,
         available_at = clock_timestamp() + interval '1 minute'
   where key = p_key and status = 'processing' and lease = p_lease
     and lease_until > clock_timestamp()
     and (p_path is null or p_path = format('v%s/%s/%s.png', version, key, lease));
  return found;
end;
$$;

revoke execute on function public.food_art_next_version(),
  public.food_resolve_reserve(text), public.food_art_status(text),
  public.food_art_request(text,text), public.food_art_claim(),
  public.food_art_finish(text,uuid,text,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.food_resolve_reserve(text), public.food_art_status(text),
  public.food_art_request(text,text), public.food_art_claim(),
  public.food_art_finish(text,uuid,text,boolean)
  to service_role;
