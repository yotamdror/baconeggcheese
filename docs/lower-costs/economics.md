# What the Google calls cost

[Handoff](README.md) · [Required changes](google.md) · [Manual search and saves](phone.md)

**Use actual billing to choose a plan.** No BEC invoice or production request counts were available. These are illustrative global pay-as-you-go USD rates checked on 13 December 2026. Recheck the billing country, rate card, negotiated terms, plan and monthly volumes at rollout.

## Worksheet

Use [Google's price list](https://developers.google.com/maps/billing-and-pricing/pricing), [SKU triggers](https://developers.google.com/maps/billing-and-pricing/sku-details/places) and [field table](https://developers.google.com/maps/documentation/places/web-service/data-fields). The highest requested response tier determines the SKU. Text and Nearby are separate. Lowering the row count alone does not reduce the charge for a search.

| Monthly SKU | Included events | USD per next 1,000 through 100k | Relevant trigger |
| --- | ---: | ---: | --- |
| Text Search Enterprise + Atmosphere | 1,000 | 40 | Built-in BEC and bagel with reviews |
| Nearby Search Enterprise + Atmosphere | 1,000 | 40 | Pizza with reviews |
| Text Search Enterprise | 1,000 | 35 | Custom food and, after G1, BEC and bagel with hours |
| Nearby Search Enterprise | 1,000 | 35 | Pizza with hours after G1 |
| Text Search Pro | 5,000 | 32 | Current manual lookup with name and coordinates |
| Text Search Essentials IDs Only | Unlimited | 0 | Only `places.id` in E1 |
| Place Details Enterprise | 1,000 | 20 | Standalone details with hours, including saved spot taps |
| Place Details Enterprise + Atmosphere | 1,000 | 25 | Non-Essentials Details ending an Autocomplete session |
| Autocomplete Requests | 10,000 | 2.83 | Billable predictions, including abandoned sessions |
| Place Details Essentials | 10,000 | 5 | Coordinates and address on selection |
| Directions legacy basic | 10,000 | 5 | Current simple walking route |
| Compute Routes Essentials | 10,000 | 5 | Possible replacement, verify selected options |
| Static Maps | 10,000 | 2 | Each requested tile |

For each SKU up to 100,000 monthly requests, use `cost(n) = max(0, n − included) × rate / 1000`. Above that, apply each published tier progressively. Sum all linked projects for each SKU. To isolate BEC's incremental cost use `cost(other projects + BEC) − cost(other projects)`. Include any other BEC features using that same SKU. Do this separately for the old and proposed mixes. Do not apply free usage once per food or per project.

**A trap at low volume.** 1,000 built-in Text searches with reviews plus 1,000 custom Text searches without reviews could each sit inside separate free allowances. Removing reviews combines those into one 2,000-event Enterprise pool and could cost $35. Check this before rolling out. Send only fields the product uses.

**Worked monthly examples.** Each row is independent, with no competing usage. Do not add the rows together.

| Scenario | Baseline | Proposed | Difference |
| --- | ---: | ---: | ---: |
| 10,000 BEC/bagel Text searches, Places only | $360 with reviews | $315 with hours and no reviews | $45 |
| Same 10,000 successful results with one eager map and two routes each | $410 total | $315 total if 10,000 routes and 2,000 maps | $95 |
| 10,000 Text searches after G1 vs E1, 20% ask for more | $315 | $215 | $100 |
| 10,000 manual sessions, four qualifying pauses and one pick each | $1,120 | $160 submit-only or $84.90 with Autocomplete | $960 or $1,035.10 |

The second row assumes the hidden SwiftUI map task fires every time. Measure this with spies. It is an upper-use scenario for that flow. The baseline adds $50 for 20,000 routes and $0 for 10,000 tiles. If only 20% of maps already load, 12,000 baseline routes cost $10. Cutting calls within a free allowance preserves headroom even when the bill stays flat.

**Spend controls.** For a given SKU, a conservative first-tier monthly allocation is `max(0, max(0, included − other usage) − safety margin + floor(1000 × approved USD / rate))`. Apply this only to paid SKUs and use request counts for the safety margin. Recompute for other tiers or plans. For a 1,000-event allowance, 32/day × 31 days is 992 only if that allowance is untouched. This illustrates the arithmetic only. Check how many people would be turned away before setting a cap. Disable optional calls before denying the core result. [Cloud alerts can lag](https://developers.google.com/maps/billing-and-pricing/manage-costs). Use the [G2 reservations](google.md#g2-guard-spend) as well as provider quotas.

**Skip a subscription initially.** [Published plans](https://developers.google.com/maps/billing-and-pricing/subscriptions) exclude Enterprise SKUs. The $100 Starter tier covers Dynamic Maps and Geocoding. BEC's `geocode-proxy` uses Text Search. Compare eligible costs to the $275 Essentials and $1,200 Pro monthly fees only after measuring sustained traffic. Included SKUs lose their pay-as-you-go free caps and overages can still be billed.

## E1. Trial a single result first

Preserve “open now” and closing time while spending less on alternatives people rarely see. This changes the drawer and adds a round trip. Ship [G1–G3](google.md) first. Measure how many people use alternatives. Run E1 behind a server switch for clients that explicitly support a partial list. No simultaneous paid control search on each request.

1. In `places-proxy/handler.ts`, add an opt-in `mode: "first"` for BEC, bagel and registered personal foods. Preserve the server-resolved query. Call [Text Search New](https://developers.google.com/maps/documentation/places/web-service/text-search) with mask `places.id` and this body. Use the actual validated origin.

   ```json
   {
     "textQuery": "bagel",
     "openNow": true,
     "rankPreference": "DISTANCE",
     "locationBias": { "circle": { "center": { "latitude": 40.75, "longitude": -73.98 }, "radius": 1200 } },
     "pageSize": 1,
     "languageCode": "en"
   }
   ```

2. An empty ID list ends successfully. Otherwise call [Place Details New](https://developers.google.com/maps/documentation/places/web-service/place-details) once for that ID on the server. Use the standalone mask `id,displayName,formattedAddress,location,currentOpeningHours,regularOpeningHours,attributions`. Confirm the ID matches, the place is open, coordinates are valid and straight-line distance is at most 1,200 m. Location bias alone cannot enforce distance. Compute the same hours label. Never send a speculative batch of Details requests.
3. On a valid first match return the existing place shape with an additive `listMode: "first"`. Render one small “More nearby” action in place of immediate alternatives. Only a tap requests `mode: "all"`, one normal Enterprise search at the same origin and category. Keep the selected card, show up to four other matches in provider order, avoid repeated requests during that display and ignore late replies. Opening the map alone never requests more results.
4. If the top ID yields an unusable match, allow **one** budgeted full search to recover and mark the list complete. No recursion. Transport errors and quota denials get the normal retry UI. Never infer “all closed” from a failed lookup. Leave pizza on [Nearby Search](https://developers.google.com/maps/documentation/places/web-service/nearby-search) with its type and circle. It lacks the same free IDs-only path. Old clients and disabled experiments always get a complete list.
5. Test empty IDs, invalid IDs, closed/unknown hours, outside radius, recovery, duplicate taps, caps and rollback. The successful first answer must cost one IDs request and one Details request. A user asking for more adds at most one full Text Search. Verify billed SKUs, including the zero-price ID mask, before expansion.

At 10,000 first matches, 10,000 standalone Details cost $180. Another 2,000 full searches cost $35. Once allowances are used, `20 + 35 × extra_search_fraction < 35` breaks even below **42.9%** for one Details per lookup. Include recovery calls and shared Details usage in the actual model. Compare against the full list at the same volume.

**Proposed go/no-go.** With explicit trial funding, use separate cohorts or scripted visits at the same representative times. Include Midtown, a river crossing, Brooklyn, late-night service, pizza and an uncommon dish. Measure only aggregates. Require at least 15% lower cost per usable open answer, no false open claims in fixtures, at most 1 percentage point drop in successful answers and no more than 300 ms added p95 latency. Check relevance manually. Insufficient data or missed thresholds mean keep full search.

## Other options

- **Text Search Pro** with `openNow: true` and no hours, rating or price fields could cost $160 for 10,000 searches. The draft's `Place.isOpen` rejects missing hours and the closing-time label would disappear. Adding a paid Details call to every result brings the example to $340. Keep this off unless a changed product contract is approved.
- **Native MapKit** merits an isolated prototype only if Google still dominates spend. Test `MKLocalSearch`, `MKDirections` walking and `MKMapSnapshotter` end to end with Apple data. Verify the [public iOS 18.2 APIs](https://developer.apple.com/documentation/mapkit/mkmapitem), especially reliable open-now evidence, BEC relevance, throttling and terms. Missing hours block parity. Never place Google results or routes on an Apple map. Do not assume unlimited free capacity.
