# BEC · Implementation handoff

**Start with the Google requests.** Stop fetching hidden reviews, loading a map before the drawer opens and calculating the same walk twice. Keep the first useful answer fast. Paying for a new drawing should be an occasional event shared across phones.

These are build instructions. They were written on 13 December 2026 against [draft PR #7](https://github.com/yotamdror/baconeggcheese/pull/7) at [5913737](https://github.com/yotamdror/baconeggcheese/tree/5913737a9280e9aadacd7d29dcc5691ef12bc543). No production changes were made for this plan. The cost examples use hypothetical traffic.

[Copy the build prompt](#copy-into-the-build-thread) · [See the cost examples](economics.md#worksheet) · [Review the release checks](#release-checklist)

## What exists

- [Main at fac5663](https://github.com/yotamdror/baconeggcheese/tree/fac56632753744cebc3ccac91ebc9aa00f9cca29) has three food pages and a manual location fallback. SwiftUI can mount neighboring pages. Check the deployed backend separately.
- **The draft** adds My foods, arbitrary dish or cuisine pages, active-page search, a shared catalog, a job queue and an individual illustration worker. The AI classifier and drawing limits default to zero. The model names come from secrets. No live model or production rollout has been verified. Start from the PR branch or its merged descendant. Reuse its implementation.
- **Still to build** are the changes below. Preserve one open answer, the drawing, big Cooper Black minutes, the arrow and the quiet drawer. Keep the three originals first. No feed, accounts, generative progress screens or new navigation bar.

## Build order

| Work | Deliverable | Can ship independently? |
| --- | --- | --- |
| [G1 · Measure and trim Places](google.md#g1-measure-and-trim-places) | Count by billing SKU, remove hidden reviews, preserve hours and response shape | Server first, after staging the dependencies |
| [G2 · Guard spend](google.md#g2-guard-spend) | Request limits across servers, fallback behavior and alerts | Server first, observe before enforcing on existing clients |
| [G3 · One walk per selection](google.md#g3-one-walk-per-selection) | Lazy maps, one route, stale request protection, attribution | Backend additions first, then iPhone |
| [A1–A3 · Individual drawings](art.md) | Measure real cost, bound retries and trial a shared library | Run in parallel with G1–G3. The draft client is required to see it |
| [P1–P3 · Location, spot search and saves](phone.md) | Search from somewhere else, find a specific place and save it locally | Build on G2–G3. Include in the same iPhone release if ready |
| [E1 · Cheaper discovery trial](economics.md) | Compare actual costs, accuracy and latency before changing the search strategy | Optional after G1–G3. Default off |

**Suggested split for parallel work.** One builder owns the Google functions, counters and SQL tests. One owns the drawing worker, catalog, seeding and its own migration. One owns SwiftUI and client tests. Agree on the G3 request fixtures and reserve distinct migration timestamps first. Keep a single owner of `ContentView.swift`. Review each change independently. Avoid deploying the entire draft just to trim a field mask.

## Copy into the build thread

> Work in yotamdror/baconeggcheese. Read AGENTS.md and docs/lower-costs/README.md from food-art-engine. Check that the base contains PR #7's code and preserve any later work. Create a working branch from that base. Implement G1 first, then G2 and G3 in reviewable commits. Follow the contracts, call-count tests and rollback instructions in google.md. Implement A1 and the offline parts of A2–A3 in parallel if practical. Build P1–P3 after G3. Keep E1 off and report whether the measured traffic would justify a trial. Preserve the visual design and the old iPhone contracts. Use local fixtures and a disposable database. Do not deploy, enable paid operations, change cloud quotas, merge or submit to Apple without separate authorization. Report the diff, commands and results, counts before and after, untested gates, required settings and rollback steps. Distinguish fixture estimates from actual billing.

## Release checklist

1. Read [the project rules](../../AGENTS.md), [product notes](../../README.md) and [food setup guide](../../supabase/FOOD_ART.md). Record current branch, base SHA, target project and actual function auth. Test a prior app's request and response fixtures alongside new ones. Configure one environment-specific Supabase origin in the build so staging never hits production. Keep all provider keys server-side.
2. Add the tests named in each plan. Run the commands below from the repo root. Also type-check new entry points such as spot-proxy. The existing SQL suites truncate tables inside a transaction. Use only a fresh, disposable local Supabase database with migrations applied. Add new suites there too. Use fake provider responses, including failures, and synthetic place data.
3. On a Mac, build and test the BEC scheme. Check real GPS, compass, permissions denied, manual origin, foreground return, shake debug, swipe wrap, large type and VoiceOver on an iPhone. Test on a small screen and a large screen. Verify a production-like old build against the additive server responses before enabling new clients.
4. **Before release**, verify the actual hosted [privacy policy](https://yotamdror.github.io/bec-privacy/), [proposed copy](../../privacy-policy/index.html), applicable public terms, historical coordinate retention, Edge logs, Apple disclosures and [privacy manifest](../../BEC/BEC/PrivacyInfo.xcprivacy). The draft stops adding coordinates to usage events. Historical rows need a separate retention decision. Check Google attribution and walking warnings on device. Update README for behavior and CHANGELOG for the actual release.
5. Stage with paid art off and synthetic Google fixtures. Any live trial needs a named project, approved limits, rollback owner and stop date. Compare request counts, costs by SKU, error and empty-result rates, and median and p95 time to the first answer. Stop on stale destinations, false open claims, unexpected billing tiers or a breached limit. Keep the old API available during adoption.

```sh
deno test supabase/functions supabase/scripts
deno check supabase/functions/{places-proxy,directions-proxy,maps-proxy,geocode-proxy,food-catalog,food-art-worker}/index.ts
psql "$LOCAL_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/food_art.sql
psql "$LOCAL_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/food_catalog.sql

xcodebuild -project BEC/BEC.xcodeproj -scheme BEC -showdestinations
xcodebuild -project BEC/BEC.xcodeproj -scheme BEC -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath /tmp/bec-derived \
  CODE_SIGNING_ALLOWED=NO build
# Use a simulator ID from -showdestinations.
xcodebuild -project BEC/BEC.xcodeproj -scheme BEC -sdk iphonesimulator \
  -destination "platform=iOS Simulator,id=$SIMULATOR_ID" -derivedDataPath /tmp/bec-derived \
  CODE_SIGNING_ALLOWED=NO test
```

## What can change after one iPhone release?

The server can add canonical foods and aliases, tune custom search terms, adjust supported model settings and future prompts, publish replacement drawings at new immutable paths, change request ceilings and switch compatible search implementations. Existing saved labels are local in the draft. Do not promise automatic label updates unless the phone refreshes them.

New layouts, interactions, providers requiring native code, privacy permissions and response shapes the app cannot decode need an iPhone build. Ship the rendering and fallback states together. Use versioned data and backward-compatible APIs for later updates. If the single-result trial is worth doing, include its optional “More nearby” state in the same native build and leave the server switch off until trial approval. Keep remote configuration limited to known values. Never download executable UI code.
