# Food catalog and individual drawings

The iOS draft, both migrations, Edge Functions and setup scripts ship together. The two paid operations have separate database quotas. Both start at zero. Existing versions keep the same three category IDs.

## Phone contract

- `POST /functions/v1/food-catalog` with `{"name":"chop cheese"}` returns a canonical page. Known aliases need no classifier. Unrecognized foods go through a server-side classifier when enabled. A successful response looks like `{"key":"chopped-cheese","label":"Chopped cheese","artStatus":"queued","imageURL":null}`.
- Save the ID and label locally. Pass the ID in the existing `category` field to `places-proxy`. Only this search needs coordinates. A successful empty search and a network error have separate UI.
- `POST /functions/v1/food-catalog` with `{"key":"chopped-cheese"}` is read-only. The phone polls while the page is active and checks again on return. States are `queued`, `processing`, `ready` and `fallback`. Only the ready response includes a URL. Failure or exhaustion of the image quota keeps the food searchable with its wordmark. A new add request can request a drawing after a limit resets. Status reads never spend quota.
- A malformed body returns 400, a rejected food 422, an unknown key 404, a rate limit 429 and a missing classifier configuration or provider failure 503. A successful catalog response does not guarantee any nearby matches.

## Test without paying for requests

From the repository root, use Deno 2. The first run downloads the pinned PNG parser. All provider calls in the tests use fixtures.

```sh
deno test supabase/functions supabase/scripts
deno check supabase/functions/{food-catalog,food-art-worker,places-proxy}/index.ts
deno lint supabase/functions/{food-catalog,food-art-worker,places-proxy,_shared/foodCatalog.ts} supabase/scripts
```

On a **disposable local Supabase database**, apply the migrations, then run the rollback-only tests as postgres with psql. The tests temporarily truncate queue tables and assume the initial zero limits. Keep them off deployed databases.

```sh
psql "$LOCAL_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/food_art.sql
psql "$LOCAL_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/food_catalog.sql
```

## Stage with the limits still at zero

1. Check the target project and its actual function auth settings. Review pending migrations before applying `20261213010000_food_art.sql` and `20261213020000_food_catalog.sql`. The second creates the private `food-art-references` bucket and public-read `food-art` bucket. Confirm no unrelated Storage policies allow untrusted writes.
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
6. Use Supabase Vault to set `food_project_url` (HTTPS project origin without a trailing slash) and `food_worker_secret` (same value as `FOOD_WORKER_SECRET`). Run `scripts/schedule-food-art.sql` in that project's SQL editor. Once per minute, Cron checks for work and sends an authenticated request via pg_net. One invocation can claim one job. The database owns the queue, so closing the phone has no effect on an accepted request.

## Enable a limited trial

Only after verifying the costs and model access, choose a budget. Example for a tiny paid trial below. A unit is an attempt, not a dollar. Each artwork claim allows one image edit and at most one visual review. Each resolution allows one text request. Concurrent misses can each use a resolution unit but share the canonical drawing. Per-requester quotas count new jobs and lookups. The global generation limit counts all claims, including retries. Google searches and hosting have separate costs.

```sql
update public.food_art_settings
set art_daily_limit=2, art_per_requester=1,
    resolve_daily_limit=4, resolve_per_requester=2
where id=1;
```

Use an unillustrated food such as ramen. Verify the first request reaches the queue, a second request reuses it, and the eventual PNG looks right on the phone. Check invalid text, an unknown dish, failed provider responses, the daily limit and a return from background. Compare the four original references with the generated drawing at phone size. The validator checks the PNG locally and requires explicit visual approval for the dish, style, safety and composition. It cannot guarantee an exact match.

## Operate and roll back

- Edit `food_art_settings.prompt` through the SQL editor to change the direction for future jobs. Its version increments automatically. Keep the prompt free of user input. The worker supplies the canonical dish. Existing images are immutable.
- A five-minute lease and a per-attempt file path prevent stale workers replacing a newer result. A transient failure can retry once after a minute. A permanent rejection or two failures leave the wordmark. A lost acknowledgement may leave an unused image and consume a retry.
- For editorial control, upload a verified transparent square PNG under a new path like `v2/ramen/approved.png` in `food-art`, then set `food_catalog.artwork` for that key to the relative path. Use 1024² or 1254². An override takes precedence over generated art. Remove an unwanted public object separately if it must become unavailable.
- Monitor job counts and UTC quotas in the SQL editor. To stop new paid work, reset the limits to zero. Already running calls may finish. To disable scheduling too, run `select cron.unschedule('bec-food-art');`. Do not drop tables while clients still use them.

```sql
select status,count(*) from public.food_art_jobs group by status;
select day,art,resolves from public.food_art_usage where requester='';
update public.food_art_settings
set art_daily_limit=0, art_per_requester=0,
    resolve_daily_limit=0, resolve_per_requester=0 where id=1;
```

## Before an iPhone release

Run the simulator build and tests in `AGENTS.md`, then check swipe wrap, long names, offline behavior, add/remove persistence, foreground refresh and a real walk on a device. Keep the three bundled pages usable throughout. Verify the previously deployed usage event retention and Apple privacy disclosures. The privacy page linked by the app lives in the separate `bec-privacy` repository. Reconcile it with the proposed copy here and actual production behavior before launch.

The catalog sends the normalized input to OpenAI for unknown foods and uses the canonical dish for artwork. No coordinates are included in those requests. The catalog stores validated canonical food names and search terms and keyed digests for unrecognized aliases. Quotas use daily keyed digests of the gateway address, with old counters cleared on later quota operations. Check which IP header the gateway sets before relying on per-requester throttling. The global daily caps are independent of that header.
