# BEC

BEC opens with bacon egg and cheese, bagel and pizza. Swipe to a food for one nearby open spot and directions in Manhattan terms, like “two blocks downtown, one avenue east.”

### My foods (unreleased)

Pull up the drawer and choose **My foods** to add a dish or cuisine. Each addition gets its own swipe page on that phone. Removing a page leaves the shared artwork intact. The three originals stay bundled.

The catalog recognizes 20 foods before any AI calls, including the three originals and the approved dumplings illustration. Additional drawings use four references and one food per job. Search can start as soon as the catalog identifies the food. A Cooper Black sign holds the place of the drawing while the worker runs or when artwork is unavailable.

See [Food catalog setup and tests](supabase/FOOD_ART.md) for the database, API contracts, privacy checks and opt-in spending limits.

## The problem

Generic map apps give you compass directions. In Manhattan, compass directions are wrong — the street grid runs 29° west of true north. "Northeast" means nothing to a New Yorker. "Two blocks uptown, one avenue east" does.

## How it works

### 1. Are you in Manhattan?

Everything about the directions logic depends on knowing whether the user is on the Manhattan grid. A bounding box isn't good enough — it would include parts of the Bronx, Queens, and New Jersey. Instead, the app uses ray casting against a hand-traced 13-vertex polygon:

```swift
// ~13 vertices tracing Manhattan clockwise from the southern tip
let poly: [(x: Double, y: Double)] = [
    (-74.0200, 40.7000), // SW Battery Park
    (-74.0060, 40.7020), // SE tip / Whitehall
    (-73.9975, 40.7065), // Seaport – Brooklyn Bridge Manhattan side
    (-73.9720, 40.7280), // FDR ~Houston St
    // ... 9 more vertices up the island
    (-74.0200, 40.7260), // SW near Holland Tunnel
]
var inside = false
var j = poly.count - 1
for i in 0..<poly.count {
    let xi = poly[i].x, yi = poly[i].y
    let xj = poly[j].x, yj = poly[j].y
    if (yi > py) != (yj > py), px < (xj - xi) * (py - yi) / (yj - yi) + xi {
        inside = !inside
    }
    j = i
}
```

A user bug report — coordinates in the East River near the Brooklyn Bridge returning `true` — drove the polygon refinement and a regression test:

```swift
@Test func reportedBugCoordinatesNotInManhattan() {
    // 40.70022, -73.99549 is in the East River near the Brooklyn Bridge,
    // not Manhattan — incorrectly returned true before the polygon fix.
    let location = CLLocation(latitude: 40.70022, longitude: -73.99549)
    #expect(LocationManager.isInManhattan(location) == false)
}
```

### 2. Grid-aligned bearing

Manhattan avenues run ~29° west of true north. To tell a user which way to walk, the app rotates the true bearing by that offset before bucketing into uptown/downtown/crosstown:

```swift
// BEC/Models.swift
let g = (b - 29 + 360).truncatingRemainder(dividingBy: 360)
switch g {
case 315..<360, 0..<45: return "uptown"
case 45..<135:          return "crosstown"
case 135..<225:         return "downtown"
default:                return "crosstown"
}
```

The same offset appears in the backend, where it's used to project each walking step onto the grid axes:

```typescript
// supabase/functions/directions-proxy/index.ts
const MANHATTAN_GRID_OFFSET = 29;
const gridRad = ((bearing - MANHATTAN_GRID_OFFSET + 360) % 360) * Math.PI / 180;
nsMeters += Math.cos(gridRad) * dist;  // positive = uptown
ewMeters += Math.sin(gridRad) * dist;  // positive = east
```

Keeping the constant in both places means the iOS direction label and the backend block description always agree on what "uptown" means.

### 3. Block size calibration

Once you have meters along each grid axis, you need to convert them to blocks. Manhattan blocks are not uniform:

- **Cross streets** (north-south): ~80 m per block
- **Avenues** (east-west): ~274 m per avenue

The edge function vector-projects all of Google's walking steps onto the grid, then divides:

```typescript
const nsBlocks  = Math.round(Math.abs(nsMeters) / 80);
const ewAvenues = Math.round(Math.abs(ewMeters) / 274);
const nsDir = nsMeters >= 0 ? "uptown" : "downtown";
const ewDir = ewMeters >= 0 ? "east" : "west";
```

The result is a human-readable string returned to the app:

```
two blocks downtown
one avenue east
```

### 4. Search strategy by category

Pizza uses Google Nearby Search for `pizza_restaurant`. BEC and bagel use Text Search. For personal foods the server looks up a registered category ID and uses the corresponding search term. It filters custom matches to confirmed open places within 1,200 meters straight-line distance. A walking route can be longer. Reviews are omitted from custom searches.

## Architecture

```
iPhone (SwiftUI)
    │
    ├── LocationManager    CLLocation + heading, isInManhattan ray cast
    ├── PlacesService   ──► Supabase Edge Function ──► Google Places API (New)
    └── DirectionsService ► Supabase Edge Function ──► Google Directions API
                                    │
                              Deno / TypeScript
                              Rate limiting · block math · hours labels · usage logging
```

The phone uses account-free Supabase endpoints. API keys and block calculations stay on the server. The places proxy records category and result count for built-in searches only. Earlier builds attempted to log rounded coordinates. This change leaves existing records untouched. The private artwork worker requires its own secret.

## QA tooling

Diagnosing location bugs from a phone is awkward. A shake-to-open debug sheet snapshots the full session state into a copyable plain-text report:

```
BEC Debug Report
Captured: Jun 3, 2026, 9:41:32 AM

--- SCREEN ---
Place:     LEO'S BAGELS
Walk time: 7 min
Direction: UPTOWN
Status:    OPEN · closes 3pm

--- LOCATION ---
Coordinates:   40.75800, -73.98550
Accuracy:      ±12 m
GPS fix:       09:41:29
isInManhattan: true

--- COMPASS ---
Heading: 344.2°

--- FEATURE FLAGS ---
blockCalculator: true

--- APP ---
Version: 1.2 (8)
iOS:     18.5
```

During development the workflow was: notice a wrong direction in the field → shake → Copy Report → paste into Claude Code mobile → fix the polygon or the grid offset. The debug sheet made it practical to close bugs from a phone without ever opening Xcode.

## Future iterations

- **Save a spot for later** — Bookmark a place (usual bodega, bagel shop, slice spot) so you can jump back without running a fresh search. Useful for “I’ll hit this one tomorrow” or a commute default that isn’t always the geographically closest pin.
- **Home Screen widget** — Glanceable walk time and direction; refresh from cache when the main app runs, with an optional manual reload (see `origin/claude/homescreen-widget-food-0gonX` for a cache-first timeline that avoids background Places/Directions calls).

## Future iterations

Not on `main` yet — each item is scoped to a branch (or remote branch) until it's ready to ship.

| Idea | Branch | Notes |
|------|--------|-------|
| Save a spot for later | — | Bookmark a usual bodega / bagel / slice without re-searching |
| Home Screen widget | `origin/claude/homescreen-widget-food-0gonX` | Cache-first timeline; no background Places/Directions polling |
| Share result | `share-button` | Small, subtle share control + App Store link in shared text |
| Success funnel analytics | `success-metrics` | Anonymous usage events (no accounts); see branch README |

## Stack

- **iOS**: Swift, SwiftUI, CoreLocation
- **Backend**: Deno (TypeScript) on Supabase Edge Functions
- **APIs**: Google Places API (New), Google Directions API
