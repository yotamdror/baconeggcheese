# lower-costs · build plan

**Problem.** Each phone visit can trigger hidden review fields, a map that loads while the drawer is
closed and the same walk routed twice. Drawings for new foods need a shared, budgeted pipeline. The
iPhone needs a different origin, a specific spot and saved spots without losing the one-answer screen.

**Goal.** Build docs/lower-costs (G1–G3, A1–A3, P1–P3) on top of PR #7 (`food-art-engine` at
88cfd9d), working on `claude/friendly-dirac-5taj4g`. E1 stays off. Nothing is deployed, no paid call
is enabled, nothing merges to `main`.

**Decisions this rests on**

- The detailed contracts in `docs/lower-costs/*.md` win over this file. This file adds the
  cross-team request/response shapes below so server and iPhone can be built in parallel.
- Budget guard: one forward migration per area with distinct timestamps.
  `20261213030000_google_budget.sql` (G2), `20261213040000_food_art_budget.sql` (A1–A2),
  `20261213050000_food_library.sql` (A3).
- Old clients keep working: every v1 request and response shape stays. New fields are additive.
- Local verification only: Deno tests with fake providers, `supabase/tests/run-local.sh` for a
  disposable PostgreSQL. No Xcode here: Swift is reviewed, not compiled, until a Mac build.

**Open questions for the owner** (defaults in bold, nothing blocks the build)

1. Google daily/monthly ceilings per SKU: **observe only, no ceilings, until a month of counts.**
2. Route preview tile: **keep the tile, loaded only when the drawer opens.**
3. Art pilot budget: **none enabled; limits stay zero.**

## Steps

| # | Step | Files | Verification | Model |
| --- | --- | --- | --- | --- |
| 1 | Harness + G1 measure and trim Places | `places-proxy`, `directions-proxy`, `maps-proxy`, `geocode-proxy` handlers, `_shared/googleMeter.ts` | Deno mask/call-count tests, `deno check` | Opus |
| 2 | G2 shared spend guard | `_shared/googleBudget.ts`, migration 0300, `tests/google_budget.sql`, race test | SQL suite, 50-caller race on local DB | Opus |
| 3 | G3 server: directions/maps v2, route token | `directions-proxy`, `maps-proxy` | token tests, call counts | Opus |
| 4 | A1 art meter | `resolve.ts`, `art.ts`, worker handler, migration 0400 | Deno usage tests | Opus |
| 5 | A2 monthly caps, terminal errors | migration 0400, `schedule-food-art.sql`, `tests/food_art_budget.sql` | SQL month rollover, race | Opus |
| 6 | A3 `art_subject`, 50-food library, dry-run seed | migration 0500, `scripts/seed-food-library.ts`, manifest | Deno + SQL, replayed manifest | Opus |
| 7 | P1–P2 server: geocode additive fields, `spot-proxy` | `geocode-proxy`, `spot-proxy` | Deno call counts | Opus |
| 8 | iPhone G3 + P1: selection owner, lazy map, one route, search near | `ContentView.swift`, services, `Origin.swift` | Swift review; Mac build later | Opus |
| 9 | iPhone P2 + P3, copy, report | `SpotSearch`, `SavedSpots.swift`, `AboutView`, `Models` | Swift review; report | Opus |

## Contracts shared by server and iPhone

New iPhone builds send the header `x-bec-client: 2` on every request (metering bucket `v2`;
anything else is `legacy`).

Errors from every Google-backed function keep the legacy `{"error": "..."}` string and add a
stable `code`:

| Status | code | Meaning | Phone |
| --- | --- | --- | --- |
| 400 | `invalid_request` | Malformed input, including malformed v2 | Bug, generic failure |
| 404 | `not_found` / `no_route` | Provider says the ID or route does not exist | Spot: offer remove/find again |
| 429 | `rate_limited` / `budget_exhausted` | Burst filter or shared cap. `Retry-After` seconds | Temporary failure, retry after cooldown |
| 502 | `upstream_failed` | Provider error | Retry |
| 503 | `guard_unavailable` / `disabled` | Guard broken (fail closed) or a server switch is off | Estimate / link fallback |

**places-proxy** (v1 unchanged request). Each place gains `attributions: [{provider, providerUri}]`.
`reviews` is always `[]`, `highlightedReview` always `null`. `rating`, `priceLevel` and
`googleMapsUri` are dropped (never displayed by any shipped build; decoded as optional).

**directions-proxy v2.** `POST {version: 2, originLat, originLng, destLat, destLng}` →
`{version: 2, durationMinutes, blockDescription, warnings: [String], copyrights: String,
routeToken?: String}`. Without `version` the legacy body and `{durationMinutes, blockDescription}`
response stay.

**maps-proxy v2.** `POST {version: 2, originLat, originLng, destLat, destLng, colorHex, routeToken?}`
→ `image/png`, `Cache-Control: private, no-store`. One Static Maps call only. No token: markers
only. Invalid/expired token or wrong endpoints: 400 before any spend. Previews switched off: 503
`disabled`.

**geocode-proxy** (v1 unchanged). Each result gains optional `placeId` and `attributions`.

**spot-proxy** (new).
`POST {action: "find", query, latitude, longitude}` →
`{results: [{placeId, name, address, latitude, longitude, attributions}]}` (≤ 5, provider order, one
Text Search Pro). `POST {action: "details", placeId}` → `{place: Place}` where `Place` decodes as the
iPhone `Place` (`id, displayName{text}, formattedAddress, location, currentOpeningHours{openNow},
regularOpeningHours{openNow}, hoursLabel, attributions`) plus `hoursKnown: Bool` (false when neither
current nor regular hours exist). One Place Details Enterprise call. Optional `refresh: true` (saved IDs
older than 12 months) first runs one free IDs-only Details call; the returned `place.id` may differ and
the phone replaces its saved ID. A missing or invalid ID returns 404 `not_found`.

**Google Maps link** (phone only, no API key): `https://www.google.com/maps/dir/?api=1&travelmode=walking&destination=<lat,lng or name>&destination_place_id=<id>`, plus `origin=lat,lng` for a manual origin.
