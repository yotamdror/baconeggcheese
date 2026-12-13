# Google request counts and spend guard

Operator guide for `places-proxy`, `directions-proxy`, `maps-proxy`, `geocode-proxy` and
`spot-proxy` (docs/lower-costs/google.md G1–G3, phone.md P2–P3). The tables and RPCs live in
migration `20261213030000_google_budget.sql`; `20261213060000_route_and_spot.sql` adds the
`walk_route` operation and the `places_details_ids` SKU. Only the service role can call the two
RPCs; the phone never names a SKU or an allowance. Food art quotas are separate (`FOOD_ART.md`).

## What is counted

Every outbound Google call, one row per Pacific day and label set in `google_usage_daily`:

| Label | Values |
| --- | --- |
| `sku` | Endpoint + highest field-mask tier actually sent, e.g. `places_text_enterprise`, `places_nearby_enterprise`, `places_text_pro`, `places_details_enterprise`, `places_details_ids` (free), `directions`, `static_maps` |
| `operation` | `food_search`, `directions_legacy`, `maps_legacy` (route and tile are two SKUs), `geocode`, `walk_route` (v2 route), `route_preview` (v2 tile), `spot_find`, `spot_details` (IDs-only refresh and Details are two SKUs); later `origin_suggest` |
| `client` | `v2` when the request has `x-bec-client: 2`, otherwise `legacy` |
| `outcome` | `attempt` (dispatched), then `success`, `empty` or `failure`; `denied` when the guard refused (no dispatch) |
| `status_class`, `latency` | `2xx`…`5xx`, `timeout`, `network`; `lt250` … `ge5000` ms |

No dish, typed text, coordinates, route, place ID, session token, address or device ID is
stored. Counts are written after the response and may be lost; the guard counters below are
the authoritative attempt counts. The `usage_events` analytics row is not a Google call.

The guard keeps its own counters in `google_budget_usage`: per SKU, per Pacific day and month,
`attempts` (allowed, never refunded, including timeouts) and `blocked`.

## Read the counts (SQL editor, as postgres)

```sql
-- Last 7 Pacific days by SKU, operation, client and outcome.
select day, sku, operation, client, outcome, sum(count) as n
from public.google_usage_daily
where day > (now() at time zone 'America/Los_Angeles')::date - 7
group by 1, 2, 3, 4, 5 order by 1 desc, 2, 3, 4, 5;

-- Month to date per SKU: compare with the billing export.
select sku, attempts, blocked from public.google_budget_usage
where period = 'month'
  and starts = date_trunc('month', now() at time zone 'America/Los_Angeles')::date
order by sku;

-- Current settings.
select * from public.google_budget_skus order by sku;
select * from public.google_budget_operations order by operation;
select * from public.google_budget_switch;
```

## Modes and switches

- **SKU mode** (`google_budget_skus.mode`): `observe` counts and always allows; `enforce` also
  applies `daily_limit` and `monthly_limit` (null = none); `off` denies. Seeded: every SKU a
  shipped path uses (including the two review SKUs, so the mask can be rolled back alone) is
  `observe` with no limits; SKUs only new paths would use are `off`, except the free
  `places_details_ids` refresh, which observes (it runs only inside `spot_details`).
- **Operations** (`google_budget_operations.enabled`): the four shipped operations and
  `walk_route` (the route new apps ask for, on the same `directions` SKU) are on.
  `spot_find`, `spot_details`, `route_preview` and `origin_suggest` are off. Enable a new
  operation only together with an enforced ceiling on its SKU (see below).
- **Emergency switch** (`google_budget_switch.emergency_stop`): true denies every Google call.

Days and months are America/Los_Angeles (Google's daily quota reset). **Verify that the invoice
month uses the same boundary** for the billing account; if it does not, months here are off by
up to a day of traffic at each end.

## Responses the phone sees

| Situation | Status | Body (`error` keeps the legacy string) |
| --- | --- | --- |
| Per-instance burst filter | 429, `Retry-After: 60` | `{"error":"Too many requests","code":"rate_limited"}` |
| SKU cap reached | 429, `Retry-After` = seconds to the next Pacific midnight or month | `{"error":"Too many requests","code":"budget_exhausted"}` |
| Operation, SKU or emergency switch off | 503 | `{"error":<legacy>,"code":"disabled"}` |
| Settings row missing, or guard unreachable (see below) | 503 | `{"error":<legacy>,"code":"guard_unavailable"}` |
| v2 map with a bad, expired or foreign route token, or any malformed v2 body | 400, nothing reserved | `{"error":…,"code":"invalid_request"}` |
| Spot details for an ID Google no longer knows | 404 | `{"error":"Place not found","code":"not_found"}` |

A denial is never an empty list or "closed". A denied legacy maps route still returns a
marker-only tile; the tile is reserved separately.

**Guard unreachable** (database down, timeout after 2 s, function missing): the four shipped
operations keep working while their SKU was last seen in `observe` (they were never guarded),
with the log line `Google budget guard unavailable; legacy call allowed`. A SKU last seen in
`enforce` or denied fails closed on that instance. Set `GOOGLE_GUARD_FAIL_CLOSED=1` in the
function secrets to fail closed everywhere. Every other operation (`walk_route`,
`route_preview`, `spot_find`, `spot_details`, `origin_suggest`) always fails closed.

## Switch a SKU to enforce

1. Observe a full month and reconcile `google_budget_usage` with the billing export by SKU.
2. Compute the monthly allocation from [economics.md](../docs/lower-costs/economics.md#worksheet):
   `max(0, max(0, included − other projects' usage) − safety margin + floor(1000 × approved USD / rate))`.
   Example, Text Search Enterprise, nothing else using the allowance, 50-request margin, $0
   approved: `max(0, 1000 − 50 + 0) = 950` per month, about `30` per day. Sum all linked
   projects on the same SKU. Recompute beyond the first tier.
3. Check who would be turned away at that daily limit:
   ```sql
   select starts, attempts, greatest(0, attempts - 30) as would_deny
   from public.google_budget_usage
   where sku = 'places_text_enterprise' and period = 'day' order by starts desc limit 31;
   ```
4. Add month-to-date calls the guard did not see (made before it was deployed, or by another
   project sharing the allowance), then enforce:
   ```sql
   insert into public.google_budget_usage (sku, period, starts, attempts)
   values ('places_text_enterprise', 'month',
           date_trunc('month', now() at time zone 'America/Los_Angeles')::date, 0)
   on conflict (sku, period, starts) do nothing;
   update public.google_budget_usage set attempts = attempts + 120  -- unseen calls
   where sku = 'places_text_enterprise' and period = 'month'
     and starts = date_trunc('month', now() at time zone 'America/Los_Angeles')::date;

   update public.google_budget_skus
   set mode = 'enforce', daily_limit = 30, monthly_limit = 950
   where sku = 'places_text_enterprise';
   ```
   Keep budget alerts at 50/80/95% in Google Cloud as well; they lag and cannot stop requests.

## Route tokens (`ROUTE_TOKEN_SECRET`)

`directions-proxy` v2 returns a five-minute `routeToken` with each walking route; `maps-proxy`
v2 draws that route on its single Static Maps call instead of asking Directions again. The
token is an HMAC-SHA256 signature over the endpoints (six decimals), expiry and polyline. It
holds no API key; it is still route data, so it is never logged.

- Set one secret for the project, read by both functions:
  `supabase secrets set ROUTE_TOKEN_SECRET="$(openssl rand -base64 48)"`. At least 32
  characters; anything shorter counts as missing.
- Missing secret: routes come back without a token and maps draw markers only. Nothing fails.
- Rotating the secret invalidates tokens issued in the last five minutes: those maps answer 400
  and the phone shows its directions link until the next route. Rotate when the secret may
  have leaked, not routinely.

## Switch on route previews, spot search and spot details

All three are off after the migration. Deploy the functions first (`spot-proxy` is new) and set
`ROUTE_TOKEN_SECRET`. Then, per feature, give its SKU an enforced ceiling (see above) and turn
the operation on:

```sql
-- Route preview tile (static_maps is shared with the legacy map).
update public.google_budget_operations set enabled = true where operation = 'route_preview';

-- Find a spot: Text Search Pro (places_text_pro is shared with geocode).
update public.google_budget_operations set enabled = true where operation = 'spot_find';

-- Spot details and saved spots: the paid Details SKU starts off; the free IDs-only refresh
-- (places_details_ids) observes. Example ceiling: 30 a day, 900 a month.
update public.google_budget_skus set mode = 'enforce', daily_limit = 30, monthly_limit = 900
where sku = 'places_details_enterprise';
update public.google_budget_operations set enabled = true where operation = 'spot_details';
```

**Roll back** any of them by setting `enabled = false` again; the next request sees it. The
phone falls back without a new paid call: with `route_preview` off it keeps the address and the
Google Maps walking link; with `walk_route` off it shows the straight-line estimate and the
link; with `spot_find` or `spot_details` off spot search shows a temporary failure and saved
spots stay listed. Old apps never use these operations.

## Incident order

1. Optional maps: `update public.google_budget_operations set enabled = false where operation = 'route_preview';`
   then legacy maps with `operation = 'maps_legacy'` (old apps keep the drawer without a tile).
   Turn the operation off rather than only `static_maps`: the legacy map spends a route first.
2. Spots: `operation = 'spot_details'`, then `operation = 'spot_find'`.
3. Routes: `operation = 'walk_route'` (new apps) and `operation = 'directions_legacy'` (old
   apps). Phones keep the straight-line estimate.
4. Keep `food_search` and `geocode` on. If search itself must be limited, put its SKU in
   `enforce` with a ceiling rather than turning it off.
5. Last resort: `update public.google_budget_switch set emergency_stop = true;`

Undo each step by setting the value back. Changes apply to the next request.

## Deploy and roll back

- Apply the migrations first. Handlers deployed without them keep the shipped paths working
  (guard unreachable, counts dropped) and log the warning above; `walk_route` fails closed
  until `20261213060000_route_and_spot.sql` is applied, so new apps show the estimate.
- Deploy the additive server before distributing an app that sends `version: 2`.
- The functions use `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (provided by Supabase) for
  the RPCs, plus the existing `GOOGLE_PLACES_API_KEY`; `directions-proxy` and `maps-proxy`
  also read `ROUTE_TOKEN_SECRET`. `places-proxy` also needs the food catalog from PR #7
  deployed.
- `config.toml` lists all five Google functions with `verify_jwt = false` (the app sends no user
  JWT). Confirm the deployed setting for `directions-proxy`, `maps-proxy` and the new
  `spot-proxy` in the dashboard before relying on it.
- Roll back one function at a time by redeploying an earlier build **that still contains the
  guard** (for example revert only the Places mask commit). Builds from before the guard are
  unguarded and uncounted for that path. Never drop the tables or delete SKU rows: counters
  are history (deleting a SKU with counters is refused) and a missing row denies. Do not relax
  an enforced ceiling as part of a rollback.

## Tests

```sh
deno test supabase/functions supabase/scripts      # fixtures only; the DB race test is skipped
supabase/tests/run-local.sh                         # disposable Postgres, all SQL suites
                                                    # (google_budget.sql, route_and_spot.sql, …)
KEEP_DB=1 supabase/tests/run-local.sh               # then, with the printed URL:
LOCAL_TEST_DATABASE_URL='<url>' deno test -A supabase/functions/_shared/googleBudget_db_test.ts
```

The DB test races 50 places requests for 2 remaining units through the real `google_reserve`
and expects exactly 2 Google calls, then measures a reservation (about 0.4–0.7 ms of database
time locally). Stop the kept cluster afterwards with `pg_ctl -D <dir> stop`.

**Not verifiable locally:** the PostgREST call path and its latency from an Edge Function, the
deployed JWT settings, `EdgeRuntime.waitUntil` on Supabase, which SKU Google actually bills for
each mask (check the billing report after a day, including that `places.attributions` does not
raise the tier and that the `id`-only Details refresh is billed as the free IDs-only SKU),
invoice-month alignment, real traffic against the example ceilings, Google's live behavior for
expired place IDs (404 `NOT_FOUND` vs 400 `INVALID_ARGUMENT`) and for Static Maps URLs near
16,384 characters.
