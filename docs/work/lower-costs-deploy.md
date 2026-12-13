# Lower costs: production deploy runbook

Owner approved the deploy on 13 December 2026. Project ref `zpstulodssnymskvjuya` (the one the
shipped app calls). There is no staging project, so every step is checked before the next.
Run from `~/Projects/baconeggcheese` on branch `claude/friendly-dirac-5taj4g`.

Rules for whoever runs this:
- **Stop and ask the owner** at every **STOP**, and whenever a command fails or prints
  something unexpected. Never improvise a fix against production.
- Never print, paste or commit a secret. Secrets go straight from a command into
  `supabase secrets set`, or the owner types them into the terminal.
- Do not change any limit, operation switch or SKU mode beyond what a step says.
- Production runs this branch's code after Part A. Tell the owner to say "make it so" afterwards
  so `main` matches production.

## Part A: server (no paid AI, every new feature stays off)

1. `git pull` and confirm `git log --oneline -1` is `9f5f942` or later.
   `supabase --version` (install with `brew install supabase/tap/supabase` if missing).
   **STOP** if not logged in: the owner runs `supabase login`.
   Then `supabase link --project-ref zpstulodssnymskvjuya`.
2. `supabase migration list`. Expect `20260425…` and `20260531…` applied remotely and
   nothing remote-only. **STOP** and show the owner the list if the remote has a migration that
   is not in `supabase/migrations/`, or if any of the six `20261213…` files is already applied.
   `20260601000000_anon_insert_policies` was never applied (checked read-only on 13 December)
   and is now an intentional no-op (`select 1`): the owner chose to keep `feedback` and
   `usage_events` closed to the public key. `places-proxy` and `submit-feedback` now write with
   the service-role key, which the existing "service role only" policies allow.
3. `supabase db push --dry-run`. It should list exactly seven: the `20260601…` no-op and the six
   `20261213…` migrations. **STOP**: show the list to the owner. On a yes, `supabase db push`.
   If `20261213050000_food_library.sql` stops with `Curated alias conflict`, **STOP**.
   Afterwards, in Storage, confirm the new `food-art` (public read) and `food-art-references`
   (private) buckets exist and no other policy lets anonymous users write to them.
   Also confirm the two tables are still closed (expect only "service role only" on each):
   `select tablename, policyname from pg_policies where schemaname = 'public' and tablename in ('feedback', 'usage_events');`
4. In the dashboard SQL editor, check that everything new is off and every paid limit is zero:
   ```sql
   select operation, enabled from public.google_budget_operations order by 1;
   -- on: food_search, directions_legacy, maps_legacy, geocode, walk_route. off: the rest.
   select sku, mode, daily_limit, monthly_limit from public.google_budget_skus order by 1;
   select art_daily_limit, art_monthly_limit, editorial_daily_limit, resolve_daily_limit
   from public.food_art_settings;   -- all 0 or null
   ```
5. Secrets. `supabase secrets list` shows names only. Confirm `GOOGLE_PLACES_API_KEY` exists.
   Then: `supabase secrets set ROUTE_TOKEN_SECRET="$(openssl rand -base64 48)"`.
6. Deploy, one at a time, stopping at the first error:
   ```sh
   for f in geocode-proxy directions-proxy maps-proxy places-proxy spot-proxy food-catalog food-art-worker submit-feedback; do
     supabase functions deploy "$f" --project-ref zpstulodssnymskvjuya --no-verify-jwt || break
   done
   ```
7. Smoke tests. `U=https://zpstulodssnymskvjuya.supabase.co/functions/v1`. Each costs at most one
   Google call, inside the free allowance. Report each status line:
   ```sh
   curl -s -X POST $U/places-proxy -H 'content-type: application/json' \
     -d '{"category":"bec","latitude":40.758,"longitude":-73.9855}' | head -c 600
   # 200; places have "attributions"; "reviews":[]; no "rating"
   curl -s -X POST $U/directions-proxy -H 'content-type: application/json' \
     -d '{"originLat":40.758,"originLng":-73.9855,"destLat":40.7614,"destLng":-73.9776}'
   # legacy shape {durationMinutes, blockDescription}
   curl -s -X POST $U/directions-proxy -H 'content-type: application/json' -H 'x-bec-client: 2' \
     -d '{"version":2,"originLat":40.758,"originLng":-73.9855,"destLat":40.7614,"destLng":-73.9776}' | head -c 300
   # version 2 with "routeToken"
   curl -s -o /dev/null -D - -X POST $U/spot-proxy -H 'content-type: application/json' \
     -d '{"action":"find","query":"katz","latitude":40.72,"longitude":-73.99}' | head -1
   # 503 (spot search is still off)
   curl -s -o /dev/null -w '%{http_code}\n' -X POST $U/food-art-worker
   # 403
   ```
   ```sh
   curl -s -X POST $U/submit-feedback -H 'content-type: application/json' \
     -d '{"message":"Deploy smoke test, please ignore","app_version":"deploy"}'
   # {"ok":true}
   ```
   Then in SQL, each shows a fresh row:
   ```sql
   select * from public.google_usage_daily order by day desc limit 10;
   select created_at, category, result_count from public.usage_events order by id desc limit 3;
   select created_at, message from public.feedback order by id desc limit 3;
   ```
   Before this deploy, `usage_events` and `feedback` may show no rows since early June: the
   functions deployed then wrote with the public key and were refused.
8. **STOP**: the owner opens the App Store BEC app on the phone: BEC, bagel and pizza load, the
   drawer opens, the map shows. If anything is wrong, roll back per `supabase/GOOGLE_BUDGET.md`
   ("Deploy and roll back") by redeploying the affected function from `main`.

## Part B: illustration pilot (paid, from OpenAI API credits)

Only after Part A passes and the owner says go.

1. Secrets: `FOOD_HASH_SECRET` and `FOOD_WORKER_SECRET` with `openssl rand -base64 48` (as in
   step A5). **STOP**: the owner types `OPENAI_API_KEY` into
   `supabase secrets set OPENAI_API_KEY=…` themselves (ideally a key from a separate BEC project
   with an OpenAI-side budget). Set `FOOD_IMAGE_MODEL=gpt-image-2.5-flare` and a low-cost
   `FOOD_TEXT_MODEL` the owner confirms is available on that key.
2. Follow `supabase/FOOD_ART.md` "Stage with the limits still at zero" steps 3 and 6: run
   `seed-food-art.ts` (reference images and dumplings), set the two Vault values, run
   `scripts/schedule-food-art.sql`.
3. Pilot of two drawings:
   ```sql
   update public.food_art_settings
   set art_daily_limit=2, art_monthly_limit=4, editorial_daily_limit=2, editorial_monthly_limit=2
   where id=1;
   ```
   Run `seed-food-library.ts` read-only against the project, then with `--apply` (FOOD_ART.md
   "Seed with a dry run first"). It admits the first two foods only.
4. **STOP**: show the owner the two drawings and `select * from public.food_art_spend;`.
5. Only on the owner's approval of the style and the spend, the rest:
   ```sql
   update public.food_art_settings
   set art_daily_limit=5, art_monthly_limit=100, editorial_daily_limit=5, editorial_monthly_limit=46
   where id=1;
   ```
   Re-run the seed with `--apply` once a day until all 46 are queued (about 10 days).
   Phones still cannot request art (`art_per_requester` and the classifier limits stay 0).

To stop paid work at any time: `update public.food_art_settings set art_daily_limit=0,
editorial_daily_limit=0 where id=1;`
