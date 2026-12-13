-- Food art budget: an aggregate meter for paid AI calls (A1), optional monthly
-- ceilings and a bounded editorial allocation (A2). Forward-only: the queue
-- functions from 20261213010000_food_art.sql are replaced in place with the
-- same signatures, grants and response shapes. Nothing here enables paid
-- work. Every daily limit and the editorial allocation stay at zero; NULL
-- monthly ceilings mean no monthly ceiling.

-- The rate card that applies to new meter rows. Change it with the prices.
alter table public.food_art_settings
  add column rate_version text not null default '2026-12-13'
    check (rate_version ~ '^[a-z0-9][a-z0-9.-]{0,31}$');

-- One row per UTC day and dimension. Durable: never deleted by quota code.
-- No food keys or names, requesters, request bodies, images, coordinates,
-- addresses or provider error text. A call without reported usage is counted
-- in missing_usage: an unknown charge, not a free one.
create table public.food_art_meter (
  day date not null,
  operation text not null check (operation in ('classify','edit','review')),
  model text not null check (model ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'),
  prompt_version integer not null check (prompt_version >= 0),
  outcome text not null
    check (outcome in ('ok','rejected','invalid','incomplete','terminal','transient')),
  rate_version text not null,
  attempts integer not null default 0 check (attempts >= 0),
  missing_usage integer not null default 0 check (missing_usage between 0 and attempts),
  input_text_tokens bigint not null default 0 check (input_text_tokens >= 0),
  input_image_tokens bigint not null default 0 check (input_image_tokens >= 0),
  -- Input the provider does not split by modality (Responses with images).
  input_unsplit_tokens bigint not null default 0 check (input_unsplit_tokens >= 0),
  -- Subsets of the input and output totals, kept for reconciliation only.
  cached_input_tokens bigint not null default 0 check (cached_input_tokens >= 0),
  output_text_tokens bigint not null default 0 check (output_text_tokens >= 0),
  output_image_tokens bigint not null default 0 check (output_image_tokens >= 0),
  reasoning_tokens bigint not null default 0 check (reasoning_tokens >= 0),
  primary key (day, operation, model, prompt_version, outcome, rate_version)
);

-- Provisional US dollar prices per million tokens. Missing rows mean unpriced.
-- Checked 13 December 2026 against the provider's pricing page (docs/lower-costs/art.md).
create table public.food_art_rates (
  rate_version text not null,
  model text not null,
  modality text not null
    check (modality in ('input_text','input_image','input_unsplit','output_text','output_image')),
  usd_per_million numeric(10,4) not null check (usd_per_million >= 0),
  primary key (rate_version, model, modality)
);
insert into public.food_art_rates (rate_version, model, modality, usd_per_million) values
  ('2026-12-13', 'gpt-image-2.5-flare', 'input_text', 5),
  ('2026-12-13', 'gpt-image-2.5-flare', 'input_image', 8),
  ('2026-12-13', 'gpt-image-2.5-flare', 'output_image', 30);

alter table public.food_art_meter enable row level security;
alter table public.food_art_rates enable row level security;
revoke all on public.food_art_meter, public.food_art_rates
  from public, anon, authenticated, service_role;

-- One provider call per invocation. Either every token count is supplied or
-- none is (missing usage). Invalid input raises; callers treat accounting as
-- best effort and never retry a paid call because of it.
create function public.food_usage_record(
  p_operation text, p_model text, p_prompt_version integer, p_outcome text,
  p_input_text bigint, p_input_image bigint, p_input_unsplit bigint,
  p_cached_input bigint, p_output_text bigint, p_output_image bigint,
  p_reasoning bigint
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  supplied integer := num_nonnulls(p_input_text, p_input_image, p_input_unsplit,
    p_cached_input, p_output_text, p_output_image, p_reasoning);
begin
  if supplied not in (0, 7) or greatest(p_input_text, p_input_image, p_input_unsplit,
      p_cached_input, p_output_text, p_output_image, p_reasoning) > 1000000000 then
    raise exception 'invalid usage';
  end if;
  insert into public.food_art_meter as m (day, operation, model, prompt_version, outcome,
      rate_version, attempts, missing_usage, input_text_tokens, input_image_tokens,
      input_unsplit_tokens, cached_input_tokens, output_text_tokens,
      output_image_tokens, reasoning_tokens)
    values ((clock_timestamp() at time zone 'UTC')::date, p_operation, p_model,
      p_prompt_version, p_outcome,
      (select rate_version from public.food_art_settings where id = 1),
      1, case when supplied = 0 then 1 else 0 end,
      coalesce(p_input_text, 0), coalesce(p_input_image, 0), coalesce(p_input_unsplit, 0),
      coalesce(p_cached_input, 0), coalesce(p_output_text, 0),
      coalesce(p_output_image, 0), coalesce(p_reasoning, 0))
  on conflict (day, operation, model, prompt_version, outcome, rate_version) do update set
    attempts = m.attempts + 1,
    missing_usage = m.missing_usage + excluded.missing_usage,
    input_text_tokens = m.input_text_tokens + excluded.input_text_tokens,
    input_image_tokens = m.input_image_tokens + excluded.input_image_tokens,
    input_unsplit_tokens = m.input_unsplit_tokens + excluded.input_unsplit_tokens,
    cached_input_tokens = m.cached_input_tokens + excluded.cached_input_tokens,
    output_text_tokens = m.output_text_tokens + excluded.output_text_tokens,
    output_image_tokens = m.output_image_tokens + excluded.output_image_tokens,
    reasoning_tokens = m.reasoning_tokens + excluded.reasoning_tokens;
  return true;
end;
$$;
revoke execute on function public.food_usage_record(text,text,integer,text,bigint,bigint,
  bigint,bigint,bigint,bigint,bigint) from public, anon, authenticated, service_role;
grant execute on function public.food_usage_record(text,text,integer,text,bigint,bigint,
  bigint,bigint,bigint,bigint,bigint) to service_role;

-- Estimated spend by UTC month for the SQL editor. A lower bound: unpriced
-- tokens and calls without usage are reported separately, never as zero cost.
create view public.food_art_spend with (security_invoker = true) as
select date_trunc('month', m.day)::date as month, m.operation, m.model,
       sum(m.attempts)::bigint as calls,
       sum(m.missing_usage)::bigint as calls_without_usage,
       sum(p.unpriced_tokens)::bigint as unpriced_tokens,
       round(sum(p.usd), 6) as estimated_usd
from public.food_art_meter m
cross join lateral (
  select coalesce(sum(t.tokens * r.usd_per_million) / 1000000, 0) as usd,
         coalesce(sum(t.tokens) filter (where r.usd_per_million is null), 0) as unpriced_tokens
  from (values ('input_text', m.input_text_tokens), ('input_image', m.input_image_tokens),
               ('input_unsplit', m.input_unsplit_tokens), ('output_text', m.output_text_tokens),
               ('output_image', m.output_image_tokens)) t(modality, tokens)
  left join public.food_art_rates r
    on r.rate_version = m.rate_version and r.model = m.model and r.modality = t.modality
) p
group by 1, 2, 3;
revoke all on public.food_art_spend from public, anon, authenticated, service_role;

-- A2. Monthly ceilings (NULL: none) and a separately bounded editorial
-- allocation for seeding the shared library. Editorial jobs use the same
-- admission, queue, claim and worker as phone requests and count against the
-- same global daily and monthly claim limits.
alter table public.food_art_settings
  add column art_monthly_limit integer check (art_monthly_limit >= 0),
  add column resolve_monthly_limit integer check (resolve_monthly_limit >= 0),
  add column editorial_daily_limit integer not null default 0
    check (editorial_daily_limit >= 0),
  add column editorial_monthly_limit integer not null default 0
    check (editorial_monthly_limit >= 0);

-- Editorial admissions are counted on the global (requester '') row only.
-- No requester identity is invented for them.
alter table public.food_art_usage
  add column editorial integer not null default 0 check (editorial >= 0);

-- Durable UTC month totals. food_art_usage deletes previous days; this does not.
create table public.food_art_monthly (
  month date primary key check (month = date_trunc('month', month)::date),
  art integer not null default 0 check (art >= 0),
  resolves integer not null default 0 check (resolves >= 0),
  editorial integer not null default 0 check (editorial >= 0)
);
alter table public.food_art_monthly enable row level security;
revoke all on public.food_art_monthly from public, anon, authenticated, service_role;

create or replace function public.food_resolve_reserve(p_requester text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  cfg public.food_art_settings;
  ts timestamptz;
  today date;
  this_month date;
begin
  select * into strict cfg from public.food_art_settings where id = 1 for update;
  ts := clock_timestamp();
  today := (ts at time zone 'UTC')::date;
  this_month := date_trunc('month', ts at time zone 'UTC')::date;
  delete from public.food_art_usage where day < today;
  if p_requester is null or octet_length(p_requester) not between 1 and 128
      or cfg.resolve_daily_limit = 0 or cfg.resolve_per_requester = 0
      or (cfg.resolve_monthly_limit is not null and coalesce(
            (select resolves from public.food_art_monthly where month = this_month), 0)
          >= cfg.resolve_monthly_limit)
      or exists (select from public.food_art_usage where day = today and
        ((requester = '' and resolves >= cfg.resolve_daily_limit) or
         (requester = p_requester and resolves >= cfg.resolve_per_requester))) then
    return false;
  end if;
  insert into public.food_art_usage (day, requester, resolves)
    values (today, '', 1), (today, p_requester, 1)
    on conflict (day, requester) do update set resolves = food_art_usage.resolves + 1;
  insert into public.food_art_monthly (month, resolves) values (this_month, 1)
    on conflict (month) do update set resolves = food_art_monthly.resolves + 1;
  return true;
end;
$$;

-- The single admission path. A phone request names a keyed requester digest;
-- an editorial request names none and uses the editorial allocation instead.
-- Queued jobs reserve global capacity, so admission never exceeds what the
-- daily and monthly claim limits can serve.
create function public.food_art_admit(p_key text, p_requester text, p_editorial boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  cfg public.food_art_settings;
  ts timestamptz;
  today date;
  this_month date;
  day_total public.food_art_usage;
  month_total public.food_art_monthly;
  queued integer;
begin
  if exists (select from public.food_art_jobs where key = p_key) then
    return public.food_art_status(p_key);
  end if;
  select * into strict cfg from public.food_art_settings where id = 1 for update;
  -- Another requester could have created the job while we waited.
  if exists (select from public.food_art_jobs where key = p_key) then
    return public.food_art_status(p_key);
  end if;
  ts := clock_timestamp();
  today := (ts at time zone 'UTC')::date;
  this_month := date_trunc('month', ts at time zone 'UTC')::date;
  delete from public.food_art_usage where day < today;
  select * into day_total from public.food_art_usage where day = today and requester = '';
  select * into month_total from public.food_art_monthly where month = this_month;
  select count(*) into queued from public.food_art_jobs where status = 'queued';
  if coalesce(day_total.art, 0) + queued >= cfg.art_daily_limit
      or (cfg.art_monthly_limit is not null
          and coalesce(month_total.art, 0) + queued >= cfg.art_monthly_limit)
      or (p_editorial and (
            coalesce(day_total.editorial, 0) >= cfg.editorial_daily_limit
            or coalesce(month_total.editorial, 0) >= cfg.editorial_monthly_limit))
      or (not p_editorial and (
            p_requester is null or octet_length(p_requester) not between 1 and 128
            or cfg.art_per_requester = 0
            or exists (select from public.food_art_usage where day = today
                       and requester = p_requester and art >= cfg.art_per_requester))) then
    return '{"status":"limited","path":null}'::jsonb;
  end if;
  insert into public.food_art_jobs (key) values (p_key);
  if p_editorial then
    insert into public.food_art_usage (day, requester, editorial) values (today, '', 1)
      on conflict (day, requester) do update set editorial = food_art_usage.editorial + 1;
    insert into public.food_art_monthly (month, editorial) values (this_month, 1)
      on conflict (month) do update set editorial = food_art_monthly.editorial + 1;
  else
    insert into public.food_art_usage (day, requester, art) values (today, p_requester, 1)
      on conflict (day, requester) do update set art = food_art_usage.art + 1;
  end if;
  return public.food_art_status(p_key);
end;
$$;

-- Same signature, grants and response shape as before.
create or replace function public.food_art_request(p_key text, p_requester text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  return public.food_art_admit(p_key, p_requester, false);
end;
$$;

-- Seeding only: a reviewed catalog food without an editorial override or a
-- bundled original. Existing jobs, including terminal failures, are returned
-- unchanged, so replaying a manifest never duplicates or resurrects work.
create function public.food_art_request_editorial(p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if p_key is null or p_key in ('bec', 'bagel', 'pizza') or not exists (
    select from public.food_catalog where key = p_key and artwork is null
  ) then
    return '{"status":"ineligible","path":null}'::jsonb;
  end if;
  return public.food_art_admit(p_key, null, true);
end;
$$;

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
                            'prompt', cfg.prompt, 'version', job.version);
end;
$$;

-- The Cron dispatch check (scripts/schedule-food-art.sql). Dispatch when an
-- expired lease needs cleanup, or when work is due and both today's and this
-- month's claim ceilings have room. Only the Cron owner calls it.
create function public.food_art_due() returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select from public.food_art_jobs
    where status = 'processing' and lease_until <= clock_timestamp()
  ) or (
    exists (
      select from public.food_art_jobs
      where status = 'queued' and available_at <= clock_timestamp()
    ) and exists (
      select from public.food_art_settings s
      left join public.food_art_usage u
        on u.day = (clock_timestamp() at time zone 'UTC')::date and u.requester = ''
      left join public.food_art_monthly m
        on m.month = date_trunc('month', clock_timestamp() at time zone 'UTC')::date
      where s.id = 1 and s.art_daily_limit > coalesce(u.art, 0)
        and (s.art_monthly_limit is null or s.art_monthly_limit > coalesce(m.art, 0))
    )
  );
$$;

revoke execute on function public.food_art_admit(text,text,boolean),
  public.food_art_request_editorial(text), public.food_art_due()
  from public, anon, authenticated, service_role;
grant execute on function public.food_art_request_editorial(text) to service_role;
