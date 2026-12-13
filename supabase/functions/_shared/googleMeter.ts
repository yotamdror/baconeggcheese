// Daily aggregate counts of outbound Google calls (G1). Each event is a
// handful of bounded labels: billing SKU, operation, client bucket, outcome,
// status class and latency bucket. Never add the dish, typed text,
// coordinates, route, place ID, session token, address or a device ID.
import type { Service } from "./foodCatalog.ts";

// Billing SKU = endpoint + the highest field-mask tier it requests. Every
// SKU in docs/lower-costs/economics.md, plus the free Place Details IDs-only
// refresh. Keep in step with both check constraints (last redefined in
// 20261213060000_route_and_spot.sql).
export type Sku =
  | "places_text_enterprise_atmosphere"
  | "places_nearby_enterprise_atmosphere"
  | "places_text_enterprise"
  | "places_nearby_enterprise"
  | "places_text_pro"
  | "places_text_ids"
  | "places_details_enterprise_atmosphere"
  | "places_details_enterprise"
  | "places_details_essentials"
  // Place Details Essentials IDs Only: free, refreshes a saved spot's ID.
  | "places_details_ids"
  | "places_autocomplete"
  | "directions"
  | "compute_routes_essentials"
  | "static_maps";

// Phone-facing features. Legacy ones serve shipped apps.
export type Operation =
  | "food_search"
  | "directions_legacy"
  | "maps_legacy"
  | "geocode"
  // directions-proxy v2: one walking route that also feeds the map tile.
  | "walk_route"
  | "spot_find"
  | "spot_details"
  | "route_preview"
  | "origin_suggest";

export type Client = "legacy" | "v2";
export type Outcome = "attempt" | "success" | "empty" | "failure" | "denied";

export interface MeterEvent {
  sku: Sku;
  operation: Operation;
  client: Client;
  outcome: Outcome;
  status_class: string;
  latency: string;
}

export type MeterSink = (events: MeterEvent[]) => Promise<unknown>;

// New apps send `x-bec-client: 2`. Anything else is a shipped build.
export const clientBucket = (req: Request): Client =>
  req.headers.get("x-bec-client")?.trim() === "2" ? "v2" : "legacy";

export function statusClass(status: number) {
  return status >= 100 && status < 600
    ? `${Math.floor(status / 100)}xx`
    : "other";
}

export function errorClass(error: unknown) {
  return (error as { name?: string })?.name === "TimeoutError"
    ? "timeout"
    : "network";
}

export function latencyBucket(ms: number) {
  for (const limit of [250, 500, 1000, 2000, 5000]) {
    if (ms < limit) return `lt${limit}`;
  }
  return "ge5000";
}

// Places (New) bills a request at the highest tier of any requested field.
// Unknown fields count as the most expensive tier so a mask edit can never
// be metered (or budgeted) as cheaper than it is.
const PLACE_FIELD_TIER: Record<string, number> = {
  id: 0,
  name: 0,
  attributions: 0,
  displayName: 1,
  formattedAddress: 1,
  location: 1,
  googleMapsUri: 1,
  types: 1,
  currentOpeningHours: 2,
  regularOpeningHours: 2,
  rating: 2,
  priceLevel: 2,
  userRatingCount: 2,
  websiteUri: 2,
  reviews: 3,
};

const PLACE_SKUS: Record<string, (Sku | null)[]> = {
  searchText: [
    "places_text_ids",
    "places_text_pro",
    "places_text_enterprise",
    "places_text_enterprise_atmosphere",
  ],
  // Nearby has no IDs-only tier. BEC never sends it a Pro-only mask.
  searchNearby: [
    null,
    null,
    "places_nearby_enterprise",
    "places_nearby_enterprise_atmosphere",
  ],
};

export function placesSku(
  endpoint: "searchText" | "searchNearby",
  fieldMask: string,
): Sku {
  const tier = Math.max(
    ...fieldMask.split(",").map((path) => {
      const field = path.trim().replace(/^places\./, "").split(".")[0];
      return PLACE_FIELD_TIER[field] ?? 3;
    }),
  );
  const sku = PLACE_SKUS[endpoint][tier];
  if (!sku) throw new Error(`No ${endpoint} SKU for tier ${tier}`);
  return sku;
}

export function meterSink(db: Service): MeterSink {
  return (events) => db.rpc("google_meter_record", { p_events: events });
}

// Fire-and-forget: the phone's response never waits for, or fails because
// of, an accounting write. EdgeRuntime.waitUntil keeps the isolate alive.
export function background(task: () => Promise<unknown>) {
  let promise: Promise<unknown>;
  try {
    promise = task().catch(() => {});
  } catch {
    return;
  }
  const runtime = (globalThis as {
    EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void };
  }).EdgeRuntime;
  if (typeof runtime?.waitUntil === "function") {
    try {
      runtime.waitUntil(promise);
    } catch {
      // Best-effort.
    }
  }
}
