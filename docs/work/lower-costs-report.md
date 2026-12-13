# Lower costs: build report

Branch `claude/friendly-dirac-5taj4g`, built on `food-art-engine` (PR #7). Nothing is deployed,
no paid limit is raised, nothing is merged to `main`, nothing is submitted to Apple.

Numbers are **fixture estimates** from tests and code reading, not billing. There is no BEC
invoice or production traffic to check them against. Rates are Google's and OpenAI's published
pay-as-you-go USD rates as recorded in `docs/lower-costs/economics.md` and `art.md` on
13 December 2026.

## Google requests per interaction (new iPhone build)

Columns are outbound Google calls: food search / walking route / Static Maps tile.
"Before" is read from the shipped code (`88cfd9d`): every search also fetched a route, and the
hidden map inside the closed drawer fetched its own route plus a tile. "After" is the
`FoodPageModelTests` acceptance matrix, passing on an iPhone 16 simulator.

| Interaction | Before | After |
| --- | --- | --- |
| Open BEC in Manhattan, drawer closed | 1 / 2 / 1 | 1 / 1 / 0 |
| Then open the drawer | +0 | +0 / +0 / +1 (reuses the route) |
| Open BEC in Brooklyn, drawer closed | 1 / 2 / 1 | 1 / 0 / 0 |
| Then open the drawer | +0 | +0 / +1 / +1 |
| Swipe quickly past two foods, stop on pizza (Manhattan) | up to 3 / 2 / 1 | 1 / 1 / 0 |
| Tap a "More nearby" alternate (Manhattan) | 0 / 2 / 1 | 0 / 1 / 0 |
| Come back to a food within 60 s | 0 | 0 |
| Heading, art finishing, redraws, background | 0 | 0 |
| Search from a typed place | 1 / 2 / 1 | 1 / 0 / 0 (estimate until the drawer opens) |
| Type an address with four pauses, pick one | 4 lookups | 1 lookup per press of Search |
| Find a spot: one search, open one result | n/a | 1 Text Search Pro + 1 Place Details |
| Open a saved spot | n/a | 1 Place Details (plus 1 free ID check if older than a year) |
| Open the Saved spots list, heart, rename, remove | n/a | 0 |

Per server request (Deno fixture tests): BEC, bagel and pizza searches drop from Enterprise +
Atmosphere to Enterprise by no longer asking for reviews, rating, price or Maps link (none were
shown). Old app builds keep working: they get `reviews: []` and no rating.

## Monthly cost, per 10,000 food searches

From the worksheet in `economics.md`, assuming nothing else shares the free allowances.

| Item | Before | After |
| --- | ---: | ---: |
| 10,000 BEC/bagel Text searches | $360 (Enterprise + Atmosphere) | $315 (Enterprise) |
| Routes | 20,000 → $50 | ≤ 10,000 → $0 (free 10,000) |
| Map tiles | 10,000 → $0 | ~2,000 (drawer opened) → $0 |
| **Total** | **$410** | **$315** (−23%) |
| 10,000 typed-address sessions | $1,120 (40,000 Pro lookups) | $160 (10,000) |

Below Google's free allowances (1,000 Enterprise searches, 10,000 routes, 10,000 tiles a month)
both columns are about $0; the change then preserves headroom rather than cutting the bill.
New features: Find a spot shares the Text Search Pro pool with typed addresses (5,000 free);
spot and saved-spot opens use Place Details Enterprise (1,000 free, then $20 per 1,000).

**Food illustrations.** Every limit ships at zero, so $0 until you raise one. The 46 starter
drawings cost $4.60 expected, $9.20 at most, at the provisional $0.10 per claim. An ongoing cap
of 150 claims a month is about $15. Image output alone is $0.013 per edit (lower bound).

**E1 (one result first).** Kept off. It saves money only if fewer than 42.9% of people open
"More nearby", and there is no traffic data yet. The new daily meter collects what is needed to
decide after a month.

## Checks run

| Check | Result |
| --- | --- |
| `deno test supabase/functions supabase/scripts` | 123 passed, 0 failed, 2 opt-in DB tests skipped (baseline 29) |
| `deno check` on places, directions, maps, geocode, spot, food-catalog, food-art-worker | all pass |
| `deno check submit-feedback` | fails here and on the base: it imports from deno.land, which this network blocks |
| `supabase/tests/run-local.sh` (disposable Postgres 16, 9 migrations) | 6 of 6 suites pass |
| 50 callers racing for 2 Google units (local DB) | 2 calls, 48 × 429 |
| 24 callers racing for one art claim (local DB) | 1 job, 1 claim, 1 paid unit |
| iPhone build (Xcode, iPhone 16 simulator, iOS 26.5) | builds; one test-only fix (`BEC.Category`) |
| BEC scheme tests | 43 of 43 pass, including the East River test and all 13 request-count tests |

## Not verified

- Screenshots (`docs/work/mocks/lower-costs/`) show the live, currently deployed backend, not this branch's server code.
- Which SKU Google actually bills for each field mask (including `places.attributions`).
- Supabase REST latency for the reservation, `EdgeRuntime.waitUntil`, deployed JWT settings.
- OpenAI usage field names against a live GPT Image 2.5 Flare reply.
- Physical-device location, heading and TestFlight behaviour.

## Deployment steps (each needs your go-ahead)

1. Apply the four new migrations (`20261213030000` to `20261213060000`) to the Supabase project.
   They are forward-only and leave every paid limit at zero and every new feature off.
2. Set secrets: `ROUTE_TOKEN_SECRET` (new, at least 32 characters). The art secrets from PR #7
   (`FOOD_HASH_SECRET`, `FOOD_WORKER_SECRET`, `OPENAI_API_KEY`, model names) only when you start
   an art trial.
3. Deploy `places-proxy`, `directions-proxy`, `maps-proxy`, `geocode-proxy`, `food-catalog`,
   `food-art-worker` and the new `spot-proxy`. Confirm `verify_jwt = false` on each in the
   dashboard. Old app builds keep working throughout.
4. Watch the daily meter for a week (`google_usage_daily`, SQL in `supabase/GOOGLE_BUDGET.md`).
5. Set enforced ceilings, then switch on `route_preview` (map tile), `spot_find` and
   `spot_details`. Until then the new app shows estimates and a Google Maps link.
6. Build on a Mac, run the tests, TestFlight, then bump the version and add a `CHANGELOG.md`
   entry before App Store submission.
7. Publish the privacy page (`privacy-policy/index.html` is the draft; the live copy is in the
   separate `bec-privacy` repo).

Rollback: turn a feature's operation off (the phone falls back to estimate and link), or
redeploy one function. Never drop the counter tables. See `supabase/GOOGLE_BUDGET.md` and
`supabase/FOOD_ART.md`.

## Visual changes (approved 13 December)

Screenshots: `docs/work/mocks/lower-costs/01`–`05` (393×852, simulated Times Square). Approved as
built, with the drawer order kept. Saved spots was changed afterwards to the shared header
(`e7c2f44`); its screenshot `05` predates that change.

- The caption under the big number reads `MIN WALK · ROUGHLY` while the time is a straight-line
  estimate.
- From a typed place, `FROM UNION SQUARE` replaces the arrow and compass word.
- The drawer's peek row carries a small "Google Maps" credit (Google requires it).
- New quiet drawer rows: `Near · Me`, `Find a spot`, `Saved spots`, then `My foods`.
- A `Walking directions` row with a heart beside it, above the rows.
- The map tile fits instead of filling, with no gradient fades, so Google's logo stays visible.
- New screens in the existing manual-entry style: Search near, Find a spot, spot detail,
  Saved spots.

## Found in passing, not changed

- `FoodCatalog.swift` (unchanged code): its `NoRedirects` delegate has the wrong signature, so
  art downloads still follow redirects.
- `submit-feedback` imports from deno.land; it cannot be type-checked here.
- Rare: if a refresh outside Manhattan changes the nearest spot while the drawer is open, one
  route can be requested before the drawer closes.
