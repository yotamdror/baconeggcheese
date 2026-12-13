# Food catalog and individual drawings

The iOS draft, the four food migrations, Edge Functions and setup scripts ship together. The two paid operations have separate database quotas. Both start at zero, with no monthly ceiling and no editorial allocation. Existing versions keep the same three category IDs.

## Phone contract

- `POST /functions/v1/food-catalog` with `{"name":"chop cheese"}` returns a canonical page. Known aliases need no classifier. Unrecognized foods go through a server-side classifier when enabled. A successful response looks like `{"key":"chopped-cheese","label":"Chopped cheese","artStatus":"queued","imageURL":null}`.
- Save the ID and label locally. Pass the ID in the existing `category` field to `places-proxy`. Only this search needs coordinates. A successful empty search and a network error have separate UI.
- `POST /functions/v1/food-catalog` with `{"key":"chopped-cheese"}` is read-only. The phone polls while the page is active and checks again on return. States are `queued`, `processing`, `ready` and `fallback`. Only the ready response includes a URL. Failure or exhaustion of the image quota keeps the food searchable with its wordmark. A new add request can request a drawing after a limit resets. Status reads never spend quota.
- A malformed body returns 400, a rejected food 422, an unknown key 404, a rate limit 429 and a missing classifier configuration or provider failure 503. A successful catalog response does not guarantee any nearby matches.

## Test without paying for requests

From the repository root, use Deno 2. The first run downloads the pinned PNG parser. All provider calls in the tests use fixtures.

```sh
deno test supabase/functions supabase/scripts
deno check supabase/functions/{food-catalog,food-art-worker,places-proxy}/index.ts supabase/scripts/seed-food-library.ts
deno lint supabase/functions/{food-catalog,food-art-worker,places-proxy,_shared/foodCatalog.ts,_shared/foodUsage.ts} supabase/scripts
```

On a **disposable local database**, apply the migrations, then run the rollback-only suites as postgres. The suites temporarily truncate queue tables and assume the initial zero limits. Keep them off deployed databases. `supabase/tests/run-local.sh` builds a throwaway UTF8 PostgreSQL cluster with Supabase stub roles, applies every migration, runs every suite (`food_art`, `food_art_budget`, `food_catalog`, `food_library`) and deletes it.

```sh
supabase/tests/run-local.sh
# Or against a database you already made disposable:
psql "$LOCAL_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/food_art_budget.sql
```

The concurrency race needs real sessions. It is skipped unless `LOCAL_TEST_DATABASE_URL` is set and local, then gates 24 same-key adds from two requester digests and expects exactly one job, one claim and one paid unit.

```sh
KEEP_DB=1 supabase/tests/run-local.sh food_art.sql   # prints the URL; stop it afterwards
LOCAL_TEST_DATABASE_URL='<url>' deno test --allow-env --allow-net --allow-read \
  --allow-write --allow-sys supabase/tests/food_art_race_test.ts
```

## Stage with the limits still at zero

1. Check the target project and its actual function auth settings. Review pending migrations before applying `20261213010000_food_art.sql`, `20261213020000_food_catalog.sql`, `20261213040000_food_art_budget.sql` and `20261213050000_food_library.sql`. The second creates the private `food-art-references` bucket and public-read `food-art` bucket. Confirm no unrelated Storage policies allow untrusted writes. The last one stops with `Curated alias conflict` if a curated name is already registered to another food; resolve that by hand. If the classifier already created a row for one of the 30 new keys, the migration keeps its label, search and artwork and adds only the subject.
2. Use Supabase's secret manager. Generate independent random secrets for `FOOD_HASH_SECRET` and `FOOD_WORKER_SECRET` (at least 32 characters each). Supabase supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to the functions. The classifier and worker use `OPENAI_API_KEY`, `FOOD_TEXT_MODEL` (structured Responses with image input) and `FOOD_IMAGE_MODEL` (multiple image references, transparent 1024² PNG edits at medium quality). Choose supported models for the project and verify access before enabling the quotas. Never put these secrets in the app or Git.
3. From a trusted shell, provide only the target `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` for seeding. The script uploads four reference PNGs and the approved dumplings image. Repeating it verifies matching bytes and preserves existing objects.
4. Deploy the three functions below to the same project. The catalog and places endpoints serve the account-free app. The worker checks its own secret even though gateway JWT checks are disabled. Verify an unauthenticated worker POST returns 403. Check the public endpoints against the deployed gateway before enabling the scheduler.

```sh
deno run --allow-read=Assets --allow-env=SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY --allow-net supabase/scripts/seed-food-art.ts
supabase functions deploy food-art-worker --project-ref "$PROJECT_REF"
supabase functions deploy food-catalog --project-ref "$PROJECT_REF"
supabase functions deploy places-proxy --project-ref "$PROJECT_REF"
```

5. Use a target-specific build for staging. The iOS source currently points to the existing BEC project. Exercise the API directly on staging before changing any client endpoints. With fresh zero quotas, dumplings should be ready and ramen should return the fallback while allowing a search.
6. Use Supabase Vault to set `food_project_url` (HTTPS project origin without a trailing slash) and `food_worker_secret` (same value as `FOOD_WORKER_SECRET`). Run `scripts/schedule-food-art.sql` in that project's SQL editor, again after applying the budget migration. Once per minute, Cron calls `food_art_due()` and only then sends an authenticated request via pg_net: when an expired lease needs cleanup, or when work is due and both today's and this month's claim ceilings have room. One invocation can claim one job. The database owns the queue, so closing the phone has no effect on an accepted request.

## Limits: daily, monthly and editorial

All limits live in the single `food_art_settings` row and are checked under its row lock, inside the same transaction that reserves the unit. A unit is an attempt, not a dollar.

| Setting | Default | Counts |
| --- | ---: | --- |
| `art_daily_limit` | 0 | Claims per UTC day, every requester and retry. Queued jobs reserve room at admission |
| `art_per_requester` | 0 | New jobs per requester digest per day |
| `art_monthly_limit` | NULL (none) | Claims per UTC month, kept in `food_art_monthly` |
| `resolve_daily_limit`, `resolve_per_requester` | 0 | Classifier calls per day, overall and per requester |
| `resolve_monthly_limit` | NULL (none) | Classifier calls per UTC month |
| `editorial_daily_limit`, `editorial_monthly_limit` | 0 | Seeding admissions. Always inside the global art limits |

`food_art_usage` keeps only today and deletes earlier days. `food_art_monthly` keeps every month. An exhausted day or month returns the same `limited` admission and empty claim as before, so a known food still opens and searches on its wordmark, and a later explicit add can queue it when capacity returns. A terminal failure stays on the wordmark until an override or a deliberate operator action.

## Enable a limited trial

Only after verifying the costs and model access, choose a budget. Each artwork claim allows one image edit and at most one visual review. Each resolution allows one text request. Concurrent misses can each use a resolution unit but share the canonical drawing. Google searches and hosting have separate costs. The staging pilot from `docs/lower-costs/art.md` sets both daily and monthly ceilings and ends before the next UTC month:

```sql
update public.food_art_settings
set art_daily_limit=2, art_monthly_limit=2, art_per_requester=1,
    resolve_daily_limit=4, resolve_monthly_limit=4, resolve_per_requester=2
where id=1;
```

Use an unillustrated food such as ramen, then chopped cheese. Verify the first request reaches the queue, a second request reuses it, and the eventual PNG looks right on the phone. Check invalid text, an unknown dish, failed provider responses, the daily and monthly limits and a return from background. Compare the four original references with the generated drawing at phone size. The validator checks the PNG locally and requires explicit visual approval for the dish, style, safety and composition. It cannot guarantee an exact match.

If the pilot passes, the proposed operating defaults are five claims a day, two new jobs per requester a day and at most 150 claims a month, with classifier limits of four a day, two per requester and 120 a month. Each needs separate approval.

## Meter and cost model

Every paid call is metered once, whether it succeeds, fails validation or errors: classifier (`classify`), image edit (`edit`) and visual review (`review`). Usage is read from the provider's reply before any validation, so a malformed PNG or a rejected review still records its tokens. `food_art_meter` holds one row per UTC day, operation, model, prompt version, outcome and rate card: attempts, calls without usage, and tokens by modality (text and image input, unsplit input for Responses with images, text and image output, plus cached and reasoning subsets). It stores no food keys or names, requesters, prompts, images, coordinates, addresses or provider error text. A call with no reported usage counts in `calls_without_usage`: an unknown charge, never zero. Recording is best effort with a 3 s timeout; a failure is logged as `Usage meter unavailable` and never fails a job or an add or triggers another provider call.

Outcomes are `ok`, `rejected` (not a food, refusal, failed check), `invalid` (unusable reply or PNG), `incomplete` (truncated), `terminal` and `transient` (provider errors, below).

```sql
-- Estimated spend by month, operation and model. A lower bound: unpriced
-- tokens and calls without usage are listed, not priced.
select * from public.food_art_spend order by month desc, operation, model;
-- Raw meter for reconciliation with the provider's usage export.
select day, operation, model, prompt_version, outcome, attempts, missing_usage,
       input_text_tokens, input_image_tokens, input_unsplit_tokens,
       output_text_tokens, output_image_tokens
from public.food_art_meter order by day desc;
-- Accepted drawings: divide total paid spend by this. Report zero separately.
select count(*) from public.food_art_jobs where status = 'ready';
select month, art, resolves, editorial from public.food_art_monthly order by month desc;
```

`food_art_rates` holds US dollars per million tokens per `rate_version`, model and modality. It ships with the provisional GPT Image 2.5 Flare card checked 13 December 2026 (`2026-12-13`: text input $5, image input $8, image output $30). The text model has no rates until one is chosen; insert them, or a new card, and set `food_art_settings.rate_version` to stamp new meter rows with it. Reconcile against the provider's totals before relying on the estimate.

**Cost model (planning, not measured).** A provisional **$0.10 per claim** covers the edit with its four references and the review. 150 claims a month is about **$15 a month for artwork**. Seeding the 46 library drawings is about $4.60 on first-pass success and at most $9.20 if every job uses its one retry. GPT Image 2.5 Flare output alone (about 439 tokens at $30 per million) is $0.01317 per edit, a lower bound. Classification, Google, hosting, price changes and unusually expensive calls are extra. Count limits alone cannot guarantee a dollar ceiling.

## Failures, retries and timing

- The queue owns the only retry: a transient failure requeues once after a minute; a second failure or a terminal one leaves the wordmark. HTTP calls never retry on their own.
- From an error reply the worker keeps only an allowlisted `error.code`, never the body. **Terminal:** 401 and 403 (credentials or permissions), 429 `insufficient_quota` (billing exhausted), moderation and other 400-class rejections such as unsupported settings. **Transient:** other 429s including `rate_limit_exceeded`, 408, 409 and 5xx, plus network errors and timeouts. Terminal reasons appear in the `Artwork unavailable` log line as fixed text, for example `Artwork API rejected images/edits (429 insufficient_quota)`.
- The classifier asks for at most 256 output tokens. Its reply is a three-field JSON object of about 60 tokens; reasoning tokens, if the chosen `FOOD_TEXT_MODEL` produces any, count too. A truncated (`incomplete`) reply returns 503 and registers nothing; check the meter's `incomplete` rows when choosing the model.
- **Timing, not verified here.** The worker gives generation a 115 s deadline that starts before the four reference downloads; claim, usage records (3 s), upload (8 s) and finish (8 s) come on top, about 145 s in the worst case. Cron's pg_net request times out at 145 s. The lease lasts five minutes, so a worker cut off by either timeout cannot publish over a newer attempt; the next claim after the lease expires requeues the job (or ends it on the second attempt). Supabase has documented a 150 s request idle timeout, a wall-clock limit of 150 s (Free) or 400 s (paid) and 2 s of CPU per request; those figures were not re-checked for this change. Confirm them on the target project and time one real generation, including the PNG check's CPU use, before enabling Cron. A lost acknowledgement may leave an unused object and use the retry, never a second published drawing.

## Starter library and editorial seeding

The catalog holds **50 canonical foods**: the original 20 plus 30 added in `20261213050000_food_library.sql` with curated lower-case aliases. All 50 can be added from My foods without a new app build. The phone's default stack stays the three originals (`Category.originals`) plus what each person adds.

| Art status | Foods |
| --- | --- |
| Bundled in the app (3) | bec, bagel, pizza |
| Approved override (1) | dumplings |
| Needs drawing: original (16) | ramen, chopped-cheese, hot-dog, taco, pastrami-on-rye, black-and-white-cookie, cheesecake, croissant, sushi, falafel, pretzel, burrito, fried-chicken, pancakes, penne-alla-vodka, soft-serve |
| Needs drawing: new cuisines (6, with subject) | thai (pad thai), chinese (egg rolls), mexican (elote), indian (samosas), korean (bibimbap), dim-sum (siu mai) |
| Needs drawing: new dishes (24) | chicken-over-rice, burger, chicken-wings, pho, shawarma, gyro, soup-dumplings, banh-mi, knish, bialy, rugelach, egg-cream, matzo-ball-soup, cannoli, italian-ice, empanada, arepa, jerk-chicken, roti, dosa, biryani, lobster-roll, donut, bubble-tea |

**`art_subject`.** A cuisine's key is not drawable, so a reviewed `food_catalog.art_subject` names one recognizable dish while the search covers the whole cuisine (`thai` searches "Thai restaurant" and draws pad thai). It uses the worker's dish rule: letters, digits and single spaces, at most 64 characters. `food_art_claim` returns it as `subject`; the worker uses it for both the edit and the review and otherwise uses the key. Only migrations and operators set it. The classifier and aliases cannot, and an invalid subject is a terminal configuration error. Change one with a reviewed `update public.food_catalog set art_subject = '...' where key = '...'`; it applies to future claims only.

**A cuisine needs no new client.** Adding "Thai" resolves through a curated alias, returns `{key, label, artStatus, imageURL}` and searches with the registered term. With an editorial override it costs zero classification and zero generation calls. To prove it in staging, upload a reviewed PNG at `v1/thai/approved.png` and set `artwork` for `thai`.

**Seed with a dry run first.** `scripts/seed-food-library.ts` reads the reviewed manifest `scripts/food-library.json` (canonical keys in drawing order). It skips bundled originals, overrides, ready or outstanding jobs and terminal failures, prints the expected calls and budget, and never calls a model.

```sh
# Offline, against the catalog a fresh project gets from migrations.
deno run supabase/scripts/seed-food-library.ts
# Read-only against a project: real skips and the room left today.
SUPABASE_SERVICE_ROLE_KEY=... deno run --allow-env=SUPABASE_SERVICE_ROLE_KEY --allow-net \
  supabase/scripts/seed-food-library.ts --target "https://$PROJECT_REF.supabase.co"
# Submit: needs both the explicit target and --apply.
SUPABASE_SERVICE_ROLE_KEY=... deno run --allow-env=SUPABASE_SERVICE_ROLE_KEY --allow-net \
  supabase/scripts/seed-food-library.ts --target "https://$PROJECT_REF.supabase.co" --apply
```

Apply submits through `food_art_request_editorial`, the same admission path phones use, with no requester identity. It admits only within `editorial_daily_limit` and `editorial_monthly_limit` (both 0 by default) and the global art limits, and stops at the first `limited`. Re-run it on a later day to resume: it rereads the catalog and queue every time, and replaying the manifest never duplicates a job. At five claims a day the 46 drawings take at least 10 days, up to 19 with retries, sharing claims with phones. For example, to let seeding use three of five daily claims, at most 46 a month:

```sql
update public.food_art_settings
set editorial_daily_limit=3, editorial_monthly_limit=46 where id=1;
```

Human-review the pilot and the first batch in staging. A failed style check stays unpublished. Promote approved art at an immutable versioned path, verify the bytes, then set `food_catalog.artwork`. Never mass-regenerate existing drawings.

## Operate and roll back

- Edit `food_art_settings.prompt` through the SQL editor to change the direction for future jobs. Its version increments automatically. Keep the prompt free of user input. The worker supplies the canonical dish. Existing images are immutable.
- A five-minute lease and a per-attempt file path prevent stale workers replacing a newer result. A transient failure can retry once after a minute. A permanent rejection or two failures leave the wordmark. A lost acknowledgement may leave an unused image and consume a retry.
- For editorial control, upload a verified transparent square PNG under a new path like `v2/ramen/approved.png` in `food-art`, then set `food_catalog.artwork` for that key to the relative path. Use 1024² or 1254². An override takes precedence over generated art. Remove an unwanted public object separately if it must become unavailable.
- Monitor job counts, UTC quotas and the meter in the SQL editor. **To stop new paid work**, set the global daily limits and the editorial allocation to zero; then nothing is claimed or admitted, whatever the monthly ceilings say. Already running calls may finish. To disable scheduling too, run `select cron.unschedule('bec-food-art');`. The catalog, approved art and food search stay available. Do not drop tables while clients still use them; the migrations are forward-only, so roll back by setting limits, not by reverting schema.

```sql
select status,count(*) from public.food_art_jobs group by status;
select day,art,resolves,editorial from public.food_art_usage where requester='';
select month,art,resolves,editorial from public.food_art_monthly order by month desc;
update public.food_art_settings
set art_daily_limit=0, art_per_requester=0,
    resolve_daily_limit=0, resolve_per_requester=0,
    editorial_daily_limit=0, editorial_monthly_limit=0 where id=1;
```

## Before an iPhone release

Run the simulator build and tests in `AGENTS.md`, then check swipe wrap, long names, offline behavior, add/remove persistence, foreground refresh and a real walk on a device. Keep the three bundled pages usable throughout. Verify the previously deployed usage event retention and Apple privacy disclosures. The privacy page linked by the app lives in the separate `bec-privacy` repository. Reconcile it with the proposed copy here and actual production behavior before launch.

The catalog sends the normalized input to OpenAI for unknown foods and uses the canonical dish for artwork. No coordinates are included in those requests. The catalog stores validated canonical food names and search terms and keyed digests for unrecognized aliases. Quotas use daily keyed digests of the gateway address, with old counters cleared on later quota operations. Check which IP header the gateway sets before relying on per-requester throttling. The global daily caps are independent of that header.
