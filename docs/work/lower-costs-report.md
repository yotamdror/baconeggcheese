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
`FoodPageModelTests` acceptance matrix (written, **not yet run**: no Xcode in this container).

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
| `deno test supabase/functions supabase/scripts` | see final run below |
| `deno check` on every function | see final run below |
| `supabase/tests/run-local.sh` (disposable Postgres 16, all migrations) | see final run below |
| 50 callers racing for 2 Google units (local DB) | 2 calls, 48 × 429 |
| 24 callers racing for one art claim (local DB) | 1 job, 1 claim, 1 paid unit |
| iPhone build and tests | **not run** (no Xcode here) |

## Not verified

- The iPhone code has never been compiled. It was written and reviewed by reading only.
- No screenshots: they need a simulator.
- Which SKU Google actually bills for each field mask (including `places.attributions`).
- Supabase REST latency for the reservation, `EdgeRuntime.waitUntil`, deployed JWT settings.
- OpenAI usage field names against a live GPT Image 2.5 Flare reply.
- Physical-device location, heading and TestFlight behaviour.
