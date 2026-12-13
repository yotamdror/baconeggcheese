import { checkRateLimit } from "../_shared/rateLimit.ts";
import {
  attributionsOf,
  deniedResponse,
  GoogleDenied,
  type GoogleDeps,
  jsonError,
  jsonOk,
  preflight,
  rateLimited,
  type Reader,
  readJson,
  startGoogle,
} from "../_shared/google.ts";
import { placesSku } from "../_shared/googleMeter.ts";

// lookupFood reads a server-approved canonical key. The caller cannot supply
// a Google query or use an unregistered food to trigger a paid search.
interface Dependencies extends GoogleDeps {
  lookupFood: (key: string) => Promise<{ key: string; search: string } | null>;
  supabaseUrl: string;
  anonKey: string;
  timeoutMs?: number;
}

interface Coordinates {
  latitude: number;
  longitude: number;
}

interface GooglePlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: Coordinates;
  currentOpeningHours?: Record<string, unknown>;
  regularOpeningHours?: Record<string, unknown>;
  attributions?: unknown;
}

const PLACES_BASE = "https://places.googleapis.com/v1";
const RADIUS_METERS = 1200; // ~15 min walk at 80 m/min

// One mask for every path. Hours alone keep the Enterprise SKU; reviews
// (Enterprise + Atmosphere), rating, price and Maps URI are never shown.
// attributions is in the IDs-only tier and does not raise the SKU.
export const FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.location",
  "places.currentOpeningHours.openNow",
  "places.currentOpeningHours.periods",
  "places.regularOpeningHours.openNow",
  "places.regularOpeningHours.periods",
  "places.attributions",
].join(",");

// Returns "closes 11pm" or "opens 7am" using NYC local time and the place's period data.
function computeHoursLabel(
  openingHours: Record<string, unknown> | null | undefined,
  now: Date,
): string | null {
  if (!openingHours) return null;
  const openNow = openingHours.openNow as boolean | undefined;
  const periods = openingHours.periods as
    | Array<{
      open?: { day: number; hour: number; minute: number };
      close?: { day: number; hour: number; minute: number };
    }>
    | undefined;
  if (!periods?.length) return null;

  // Current NYC time components
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "long",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(now);
  const dayNames: Record<string, number> = {
    Sunday: 0,
    Monday: 1,
    Tuesday: 2,
    Wednesday: 3,
    Thursday: 4,
    Friday: 5,
    Saturday: 6,
  };
  const currentDay =
    dayNames[parts.find((p) => p.type === "weekday")?.value ?? "Sunday"] ?? 0;
  const currentHour =
    parseInt(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const currentMin = parseInt(
    parts.find((p) => p.type === "minute")?.value ?? "0",
  );
  const currentMins = currentHour * 60 + currentMin;

  const fmt = (hour: number, minute: number): string => {
    const suffix = hour < 12 ? "am" : "pm";
    const h = hour % 12 || 12;
    return minute === 0
      ? `${h}${suffix}`
      : `${h}:${minute.toString().padStart(2, "0")}${suffix}`;
  };

  if (openNow) {
    for (const period of periods) {
      if (!period.close) return null; // 24/7
      const { day: od, hour: oh, minute: om } = period.open ??
        { day: 0, hour: 0, minute: 0 };
      const { day: cd, hour: ch, minute: cm } = period.close;
      const openMins = oh * 60 + om;
      const closeMins = ch * 60 + cm;
      const active =
        (od === cd && od === currentDay && currentMins >= openMins &&
          currentMins < closeMins) ||
        (od !== cd && od === currentDay && currentMins >= openMins) ||
        (od !== cd && cd === currentDay && currentMins < closeMins);
      if (active) return `closes ${fmt(ch, cm)}`;
    }
    return null;
  } else {
    for (let offset = 0; offset <= 7; offset++) {
      const checkDay = (currentDay + offset) % 7;
      for (const period of periods) {
        if ((period.open?.day ?? 0) !== checkDay) continue;
        const openMins = (period.open?.hour ?? 0) * 60 +
          (period.open?.minute ?? 0);
        if (offset === 0 && openMins <= currentMins) continue;
        return `opens ${fmt(period.open!.hour, period.open!.minute)}`;
      }
    }
    return null;
  }
}

function validCoordinates(latitude: unknown, longitude: unknown) {
  return typeof latitude === "number" && Number.isFinite(latitude) &&
    Math.abs(latitude) <= 90 && typeof longitude === "number" &&
    Number.isFinite(longitude) && Math.abs(longitude) <= 180;
}

// Text Search only biases the ranking towards the circle. Enforce its
// straight-line radius locally. Actual walking time is obtained separately.
function withinRadius(a: Coordinates, b: Coordinates): boolean {
  const radians = Math.PI / 180;
  const deltaLat = (b.latitude - a.latitude) * radians;
  const deltaLon = (b.longitude - a.longitude) * radians;
  const h = Math.sin(deltaLat / 2) ** 2 +
    Math.cos(a.latitude * radians) * Math.cos(b.latitude * radians) *
      Math.sin(deltaLon / 2) ** 2;
  return h <= Math.sin(RADIUS_METERS / (2 * 6371000)) ** 2;
}

function usableMatch(place: GooglePlace, center: Coordinates): boolean {
  if (
    typeof place?.id !== "string" || !place.id ||
    typeof place.displayName?.text !== "string" || !place.displayName.text ||
    !place.location
  ) return false;
  const open = place.currentOpeningHours?.openNow ??
    place.regularOpeningHours?.openNow;
  return open === true &&
    validCoordinates(place.location.latitude, place.location.longitude) &&
    withinRadius(center, place.location);
}

export function createPlacesHandler(deps: Dependencies) {
  const clock = deps.clock ?? Date.now;
  return async (req: Request) => {
    if (req.method === "OPTIONS") return preflight();
    if (req.method !== "POST") {
      return jsonError("Use POST", 405, "invalid_request");
    }
    if (!checkRateLimit(req, 20)) return rateLimited();

    const { category, latitude, longitude } = await readJson(req) ?? {};
    if (
      typeof category !== "string" || category.length > 64 ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(category) ||
      !validCoordinates(latitude, longitude)
    ) {
      return jsonError(
        "Invalid category or coordinates",
        400,
        "invalid_request",
      );
    }
    if (!deps.googleKey) {
      return jsonError("Place search unavailable", 503, "disabled");
    }

    const google = startGoogle(deps, req);
    try {
      const custom = !["bec", "bagel", "pizza"].includes(category);
      const center = { latitude, longitude } as Coordinates;
      let query = category === "bec" ? "bacon egg and cheese" : category;
      if (custom) {
        const food = await deps.lookupFood(category);
        if (!food || food.key !== category || !food.search.trim()) {
          return jsonError("Unknown category", 400, "invalid_request");
        }
        query = food.search;
      }

      const search = category === "pizza"
        ? nearbyPizza(center)
        : textSearch(query, center, custom);
      const results = await google.call({
        sku: placesSku(search.endpoint, FIELD_MASK),
        operation: "food_search",
        url: `${PLACES_BASE}/places:${search.endpoint}`,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": deps.googleKey,
            "X-Goog-FieldMask": FIELD_MASK,
          },
          body: JSON.stringify({
            ...search.params,
            rankPreference: "DISTANCE",
            maxResultCount: 10,
            languageCode: "en",
          }),
        },
        timeoutMs: deps.timeoutMs ?? 10_000,
      }, readPlaces);

      const now = new Date(clock());
      const places = results
        .filter((place) => !custom || usableMatch(place, center))
        .map((place) => {
          const hours = custom && place.currentOpeningHours?.openNow == null
            ? place.regularOpeningHours
            : place.currentOpeningHours ?? place.regularOpeningHours;
          // Explicit fields only. Shipped apps decode both review keys as
          // optional; they stay empty.
          return {
            id: place.id,
            displayName: place.displayName,
            formattedAddress: place.formattedAddress,
            location: place.location,
            currentOpeningHours: place.currentOpeningHours,
            regularOpeningHours: place.regularOpeningHours,
            attributions: attributionsOf(place.attributions),
            hoursLabel: computeHoursLabel(hours, now),
            highlightedReview: null,
            reviews: [],
          };
        });

      // The existing usage_events table only accepts the three built-in IDs.
      if (!custom) void logUsageEvent(deps, category, places.length);

      return jsonOk({ places });
    } catch (error) {
      // A denial is never an empty list: the phone must not show "closed".
      if (error instanceof GoogleDenied) {
        return deniedResponse(error, "Place search unavailable");
      }
      // Don't log the request or upstream response: both can contain coordinates.
      return jsonError("Place search unavailable", 502, "upstream_failed");
    } finally {
      google.flush();
    }
  };
}

function nearbyPizza(center: Coordinates) {
  return {
    endpoint: "searchNearby" as const,
    params: {
      includedTypes: ["pizza_restaurant"],
      locationRestriction: { circle: { center, radius: RADIUS_METERS } },
    },
  };
}

function textSearch(query: string, center: Coordinates, custom: boolean) {
  return {
    endpoint: "searchText" as const,
    params: {
      textQuery: query,
      locationBias: { circle: { center, radius: RADIUS_METERS } },
      ...(custom ? { openNow: true } : {}),
    },
  };
}

const readPlaces: Reader<GooglePlace[]> = async (res) => {
  if (!res.ok) throw new Error("Places API error");
  const { places = [] } = await res.json() ?? {};
  if (!Array.isArray(places)) throw new Error("Invalid Places API response");
  return { outcome: places.length ? "success" : "empty", value: places };
};

async function logUsageEvent(
  deps: Dependencies,
  category: string,
  resultCount: number,
) {
  if (!deps.supabaseUrl || !deps.anonKey) return;
  try {
    const res = await (deps.fetcher ?? fetch)(
      `${deps.supabaseUrl}/rest/v1/usage_events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: deps.anonKey,
          Authorization: `Bearer ${deps.anonKey}`,
          Prefer: "return=minimal",
        },
        body: JSON.stringify({ category, result_count: resultCount }),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      },
    );
    await res.body?.cancel();
  } catch {
    // Usage counts are best-effort.
  }
}
