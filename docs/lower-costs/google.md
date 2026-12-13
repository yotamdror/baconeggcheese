# Google requests · Required work

[Handoff](README.md) · [Prices and experiments](economics.md) · [Phone flows](phone.md)

Keep the nearest open result and the existing walking experience. Count **outbound provider calls**. One request from a phone can cause multiple charges.

## G1. Measure and trim Places

**Trace first.** To compare [the draft client](../../BEC/BEC/ContentView.swift) with main, use `git show fac5663:BEC/BEC/ContentView.swift` to inspect the old `.task(id: locationKey)`. The draft already guards the active tab and foreground scene. Its 60-second check runs when the task restarts while view state survives. It is neither a polling interval nor a guaranteed cross-tab cache.

| Entry in the draft | Current upstream work | Target |
| --- | --- | --- |
| [places-proxy](../../supabase/functions/places-proxy/handler.ts) | BEC and bagel use Text Search, pizza uses Nearby. All three request reviews. Custom foods use Text Search without reviews | One search per settled screen, no review fields |
| [directions-proxy](../../supabase/functions/directions-proxy/index.ts) | One walking Directions request after finding or selecting a place, even when the screen ignores it | One route where shown |
| [maps-proxy](../../supabase/functions/maps-proxy/index.ts) | One more Directions request for a polyline, then one Static Maps image. Hidden drawer content stays mounted | Zero while closed, no duplicate route for the new app |
| [geocode-proxy](../../supabase/functions/geocode-proxy/index.ts) | Text Search Pro on each qualifying typing pause | One explicit submission or [Autocomplete](phone.md) |

1. Extract testable handlers for directions, maps and geocode following `createPlacesHandler`. Leave Deno environment reads and serving in each `index.ts`. Inject the provider transport and clock. Validate method, key presence, bounded inputs, finite coordinates and valid categories before dispatch. Keep the legacy payloads. Use timeouts, reject redirects and strip bodies, URLs, raw errors and keys from logs.
2. Record daily counts by **actual endpoint + field-mask tier**, operation, bounded client version bucket (legacy or new), status class and latency bucket. Count the two existing map subcalls independently. Split search, directions, static, manual, details and prediction traffic. Count attempts, successes, empty answers, failures and denied requests separately. Track app-visible outcomes using fixture tests or approved aggregate telemetry. Never include the dish, typed text, coordinates, route, place ID, session token, raw IP or an enduring device ID. The draft's `usage_events` only covers successful original categories and misses most of this.
3. Get a read-only billing export by project, SKU and date for a complete month, plus current usage across the linked billing account. Reconcile against the [worksheet](economics.md). If absent, produce a fixture report with assumptions. Check for overlapping allowances when combining custom and built-in traffic. Keep metering independent of the planned mask change so the baseline can be measured first.
4. In `places-proxy/handler.ts` remove the branch adding `places.reviews` and the review-selection helpers. Explicitly return `reviews: []` and `highlightedReview: null` for old decoders, even if a fixture includes reviews. The drawer has `reviewsEnabled = false`. Request `places.attributions` and forward attribution data. Preserve IDs, display names, formatted addresses, locations, current and regular `openNow` and periods. Preserve the current query strategy, ordering, hours labels, radius checks and custom catalog allowlist. Trim rating, price and Maps URI only after checking supported clients. Hours alone keep the Enterprise rate.
5. Update [handler_test.ts](../../supabase/functions/places-proxy/handler_test.ts), which currently **expects** reviews for built-ins. Assert the exact allowed mask for all four paths, no wildcard, zero calls for invalid input, open/closed/unknown precedence, missing hours, empty vs failure and legacy decoding. Include a Google error body containing synthetic sensitive values and assert no logging. Do not count the Supabase analytics POST as a Google dispatch.

**Ship independently.** For a hotfix before #7 lands, port just the mask and compatible response to the deployed handler (`index.ts` on main). The draft handler imports the custom catalog. Stage that dependency before deploying the draft. Roll back to the previous compatible handler on a decoder or relevance regression. Check the effective invoice before claiming savings.

## G2. Guard spend

`_shared/rateLimit.ts` is per runtime instance. Keep it as a burst filter. Add a shared database limit for every billable path, including old app versions. Use a new migration and a proposed `_shared/googleBudget.ts`. Keep art quotas separate.

1. Define a server-owned enum for each SKU in the worksheet. Store per-SKU mode (`observe`, `enforce`, `off`), daily and monthly attempt limits and aggregate counters keyed by SKU and period. Add a global emergency switch. Restrict tables with RLS, revoke public access and grant only the narrow reservation RPC to the service role. The caller never chooses a SKU or allowance.
2. In a single transaction, obtain the settings and relevant period locks in stable order, compute provider day/month boundaries from database time, check both caps, then increment both or neither. Use Pacific time for Google's daily resets and verify invoice month alignment with the account. Commit before network I/O. Record blocked attempts separately. Reserve immediately before **each** outbound fetch including retries, recovery searches, legacy routes inside maps and final Details calls. Never refund ambiguous timeouts. Count even zero-price IDs requests for abuse limits. Set no automatic paid retries.
3. Observe old paths first. Backfill or subtract month-to-date calls before enabling enforcement. Assign explicit ceilings from the owner's budget and other projects' usage. New optional paths default off. Enforced paths fail closed on missing settings or database errors. Use a short-lived keyed digest of a verified gateway address for requester throttling if needed. Treat shared networks carefully. Public routes require global controls even when the address cannot be trusted.
4. Set API restrictions and provider quotas where supported. Check deployed JWT behavior for each endpoint, especially maps and directions which lack explicit entries in [config.toml](../../supabase/config.toml). Do not expose server or service-role keys to the app. Alert on projected overruns, unexpected SKUs and 50/80/95% usage. Budget emails and invoice exports can lag. They cannot enforce request limits.
5. On a local cap return 429 with a stable code and seconds in `Retry-After`. A broken guard returns 503. Preserve the legacy `error` string. Search shows a temporary failure with a deliberate retry after cooldown. On route failure keep an approximate walk and cardinal direction. On map failure keep the address and navigation link. Never turn a denial into a false “closed” or launch a more expensive fallback.

**Tests.** On a disposable database, race 50 independent callers for two remaining units. Expect exactly two upstream invocations. Test zero, disabled, observe, daily and monthly rollover, DST, missing config, failed reservation, timeout, double-click and the two legacy map operations. Verify anonymous roles cannot modify counters, change caps or call the RPC. Report marginal database latency and reconcile sums with an injected fake provider. During an incident disable optional maps first, then routes, keeping the food search allocation independent. Roll back individual handlers without dropping counters or relaxing enforced ceilings.

## G3. One walk per selection

**Contract first.** Preserve legacy POST shapes. Add `version: 2` to new directions and map requests. Return 400 on malformed v2 input, never fall through to v1. Deploy the additive server before distributing the client.

- `directions-proxy` keeps `originLat, originLng, destLat, destLng`. For v2 return `durationMinutes, blockDescription, warnings, copyrights, routeToken?` from one walking route. Token is a short-lived signed envelope for the current display only. Bind version, endpoints, expiry and the returned encoded overview polyline using a server-only HMAC secret. Use one canonical coordinate encoding and constant-time signature verification. Limit size and lifetime, e.g. 16 KiB and five minutes. If signing or a polyline is unavailable return the time without a token. Keep Google credentials out of it. Treat the envelope as sensitive route data.
- `maps-proxy` v2 accepts the same endpoints, `colorHex` and optional token. Validate signature, expiry, length, endpoints and color before constructing a provider URL with encoded parameters. Invalid tokens fail before spending. A deliberately omitted token yields a marker-only map. Oversize provider URLs fall back to markers before dispatch. **This branch can only call Static Maps.** A tile error leaves a directions link. No new route to repair a missing preview. Replace `public, max-age=300` with `private, no-store` and prevent URL, token and body logging. Guard v1's two calls separately and measure remaining legacy traffic. Keep a server switch to disable previews without disabling search.
- Preserve `buildBlockDescription`, [29° grid logic](../../BEC/BEC/Models.swift) and [East River test](../../BEC/BECTests/BECTests.swift) at `40.70022, -73.99549`. [Directions is a legacy API](https://developers.google.com/maps/documentation/directions/policies). Existing enabled projects can keep it. For a new project use [Compute Routes](https://developers.google.com/maps/documentation/routes/compute_route_directions) behind the same adapter. Request WALK, one route and just duration, step locations/distances, polyline and required warnings. Verify the Essentials SKU, required walking notice and fixture parity. Never query both providers for a single walk.

**Client changes.** In [ContentView.swift](../../BEC/BEC/ContentView.swift), [DirectionsService](../../BEC/BEC/DirectionsService.swift) and [PlacesService](../../BEC/BEC/PlacesService.swift), inject transports and a clock. Use one main-actor owner for active selection and tasks.

1. Keep the draft foreground, real-tab and 200 m GPS guards. Trigger initial visible search immediately. On a swipe wait about 250 ms, cancel on another selection and check again before dispatch. Coalesce simultaneous work for the same category, origin generation and retry number. Keep only current presentation state and active work. No speculative requests or persistent Google response cache. Heading, art polls, view redraws and wrapper tabs issue zero searches.
2. Publish the place as soon as search succeeds. Use `Place.walkingMinutes` as an explicitly approximate value while waiting or when routing fails. Replace `load` and the unstructured selection task in `selectPlace` with one route task keyed by origin generation and selected ID. Ignore late replies after movement, switching tabs, backgrounding or choosing another result. Keep the debug snapshot in sync with the displayed minutes.
3. For a device origin in Manhattan, refine the estimate once. Outside Manhattan keep the existing estimate and skip routing until a routed preview is actually opened. For manual origins use [P1](phone.md). Replace the map's visibility-by-opacity side effect with a conditional task requiring an active, expanded drawer. Wait for the existing route task if pending. Never request routes for alternative rows.
4. Key preview state on origin generation, destination, route generation and color. Clear on change. On a failed route show markers or a link. Remove the fictional route placeholder on failure. Keep the text and tap action usable if the tile is disabled. If even lower spend is needed, test an explicit “Open walking directions” link in place of the tile. Defer Manhattan routing to the drawer only as a separately approved UX change.
5. Follow the [display requirements](phone.md#display-and-data-rules) on every state showing provider data. Do not cover credits with gradients or cropping. Show returned warnings with the route.

**Acceptance matrix for new clients.** Count deltas from one scripted interaction with synthetic fixtures and spies on both sides. “Search” here means an outbound food discovery search. No artwork requests in these totals.

| Action | Search | Directions | Static |
| --- | ---: | ---: | ---: |
| Open Manhattan on BEC, drawer closed | 1 | 1 | 0 |
| Then open that drawer while routing is pending | 0 | 0 additional | 1 |
| Start in Brooklyn, drawer closed | 1 | 0 | 0 |
| Then open a routed preview there | 0 | 1 | 1 |
| Rapidly pass two tabs before settling on pizza in Manhattan | 1 Nearby | 1 | 0 |
| Tap an already listed alternate in Manhattan, drawer closes | 0 | 1 | 0 |
| Empty result, failed search or search denied | 1 attempt or 0 if denied | 0 | 0 |
| Rotate phone, receive heading, finish art, inactive tab or background task | 0 | 0 | 0 |
| Change origin, same destination ID | 1 | At most 1 | 0 until opened |

Test malformed and expired tokens, wrong origin, missing polyline, disabled maps, slow A after selecting B, GPS changes mid-flight and stale tiles. Cancellation after a fetch starts can still cost money. Include those dispatches in counters. Roll back previews to links and routes to estimates independently. Keep v2 decoders available while any released app uses them.
