-- Food art budget: an aggregate meter for paid AI calls (A1). Forward-only.
-- Nothing here enables paid work. Every limit keeps its zero default.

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
