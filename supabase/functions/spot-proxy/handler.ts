// spot-proxy (docs/lower-costs/phone.md P2, P3): find a particular business
// by name and fetch one spot's fresh details. The phone names an action and
// its inputs; the server owns every URL, field mask, SKU and operation.
// Never log the query, coordinates, place IDs or provider bodies.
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
  validLatLng,
} from "../_shared/google.ts";
import { placesSku, type Sku } from "../_shared/googleMeter.ts";
import { computeHoursLabel } from "../_shared/hours.ts";

const PLACES_BASE = "https://places.googleapis.com/v1";
const FAILED = "Internal server error";
const NOT_FOUND = "Place not found";

// The phone stores and sends only IDs of this shape (Origin.swift).
export const PLACE_ID = /^[A-Za-z0-9_-]{1,512}$/;
export const MIN_QUERY_LENGTH = 2;
export const MAX_QUERY_LENGTH = 120;
export const MAX_RESULTS = 5;
// phone.md P2 names no radius for "biased to the chosen origin". 2 km is
// about a 25-minute walk; Text Search only ranks by it, never filters.
export const FIND_BIAS_RADIUS_METERS = 2000;

// Text Search Pro: IDs, names, addresses, locations and credits only. No
// hours or ratings in suggestions.
export const FIND_FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.location",
  "places.attributions",
].join(",");
const FIND_SKU = placesSku("searchText", FIND_FIELD_MASK);

// Standalone Place Details Enterprise (the economics.md E1 details mask).
export const DETAILS_FIELD_MASK =
  "id,displayName,formattedAddress,location,currentOpeningHours," +
  "regularOpeningHours,attributions";
const DETAILS_SKU: Sku = "places_details_enterprise";
// Place Details Essentials IDs Only (free): refreshes an old saved ID.
export const REFRESH_FIELD_MASK = "id";
const REFRESH_SKU: Sku = "places_details_ids";

interface GooglePlace {
  id?: unknown;
  displayName?: { text?: unknown };
  formattedAddress?: unknown;
  location?: { latitude?: unknown; longitude?: unknown };
  currentOpeningHours?: Record<string, unknown>;
  regularOpeningHours?: Record<string, unknown>;
  attributions?: unknown;
}

const validId = (id: unknown): id is string =>
  typeof id === "string" && PLACE_ID.test(id);

const readCandidates: Reader<unknown[]> = async (res) => {
  if (!res.ok) throw new Error("Places API error");
  const { places = [] } = await res.json() ?? {};
  if (!Array.isArray(places)) throw new Error("Invalid Places API response");
  const results = places.flatMap((place: GooglePlace) => {
    const { latitude, longitude } = place?.location ?? {};
    if (!validId(place?.id) || !validLatLng(latitude, longitude)) return [];
    return [{
      placeId: place.id,
      name: typeof place.displayName?.text === "string"
        ? place.displayName.text
        : "",
      address: typeof place.formattedAddress === "string"
        ? place.formattedAddress
        : "",
      latitude,
      longitude,
      attributions: attributionsOf(place.attributions),
    }];
  }).slice(0, MAX_RESULTS);
  return { outcome: results.length ? "success" : "empty", value: results };
};

// Details answers. A 404, NOT_FOUND or INVALID_ARGUMENT means the ID is gone
// or was never valid: an empty answer (null), which the phone offers to
// remove or find again. `accept` checks the place; a failed check is an
// upstream failure, never a "not found".
function readPlace(
  accept: (place: GooglePlace) => boolean,
): Reader<GooglePlace | null> {
  return async (res) => {
    if (!res.ok) {
      const status = await res.json().then(
        (data) => data?.error?.status,
        () => null,
      );
      if (
        res.status === 404 || status === "NOT_FOUND" ||
        (res.status === 400 && status === "INVALID_ARGUMENT")
      ) return { outcome: "empty", value: null };
      throw new Error("Places API error");
    }
    const place = await res.json();
    if (!place || typeof place !== "object" || Array.isArray(place)) {
      throw new Error("Invalid Places API response");
    }
    if (!accept(place)) throw new Error("Invalid Places API response");
    return { outcome: "success", value: place };
  };
}

// Only the status the phone decodes. Hours stay on the server.
function hoursOf(hours: Record<string, unknown> | undefined) {
  return typeof hours?.openNow === "boolean"
    ? { openNow: hours.openNow }
    : null;
}

export function createSpotHandler(deps: GoogleDeps & { timeoutMs?: number }) {
  const clock = deps.clock ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? 8000;

  return async (req: Request) => {
    if (req.method === "OPTIONS") return preflight();
    if (req.method !== "POST") {
      return jsonError("Use POST", 405, "invalid_request");
    }
    if (!checkRateLimit(req, 20)) return rateLimited();

    const body = await readJson(req) ?? {};
    if (body.action === "find") return await find(body, req);
    if (body.action === "details") return await details(body, req);
    return jsonError("Unknown action", 400, "invalid_request");
  };

  async function find(body: Record<string, unknown>, req: Request) {
    const { query, latitude, longitude } = body;
    const text = typeof query === "string"
      ? query.trim().replace(/\s+/g, " ")
      : "";
    const length = [...text].length;
    if (
      length < MIN_QUERY_LENGTH || length > MAX_QUERY_LENGTH ||
      /\p{Cc}/u.test(text)
    ) {
      return jsonError("Invalid query", 400, "invalid_request");
    }
    if (!validLatLng(latitude, longitude)) {
      return jsonError("Invalid coordinates", 400, "invalid_request");
    }
    if (!deps.googleKey) return jsonError(FAILED, 503, "disabled");

    const google = startGoogle(deps, req);
    try {
      const results = await google.call({
        sku: FIND_SKU,
        operation: "spot_find",
        url: `${PLACES_BASE}/places:searchText`,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": deps.googleKey,
            "X-Goog-FieldMask": FIND_FIELD_MASK,
          },
          body: JSON.stringify({
            textQuery: text,
            locationBias: {
              circle: {
                center: { latitude, longitude },
                radius: FIND_BIAS_RADIUS_METERS,
              },
            },
            pageSize: MAX_RESULTS,
            languageCode: "en",
          }),
        },
        timeoutMs,
      }, readCandidates);
      return jsonOk({ results });
    } catch (error) {
      return failure(error);
    } finally {
      google.flush();
    }
  }

  async function details(body: Record<string, unknown>, req: Request) {
    const { placeId, refresh } = body;
    if (!validId(placeId)) {
      return jsonError("Invalid placeId", 400, "invalid_request");
    }
    if (refresh != null && typeof refresh !== "boolean") {
      return jsonError("Invalid refresh", 400, "invalid_request");
    }
    if (!deps.googleKey) return jsonError(FAILED, 503, "disabled");

    const request = (id: string, mask: string, sku: Sku) => ({
      sku,
      operation: "spot_details" as const,
      // One path segment, whatever the ID holds.
      url: `${PLACES_BASE}/places/${encodeURIComponent(id)}?languageCode=en`,
      init: {
        method: "GET",
        headers: { "X-Goog-Api-Key": deps.googleKey, "X-Goog-FieldMask": mask },
      },
      timeoutMs,
    });

    const google = startGoogle(deps, req);
    try {
      // Saved IDs older than 12 months: confirm or replace the ID first with
      // the free IDs-only call, then fetch details for the current ID.
      let id = placeId;
      if (refresh === true) {
        const fresh = await google.call(
          request(id, REFRESH_FIELD_MASK, REFRESH_SKU),
          readPlace((place) => validId(place.id)),
        );
        if (!fresh) return jsonError(NOT_FOUND, 404, "not_found");
        id = fresh.id as string;
      }
      const place = await google.call(
        request(id, DETAILS_FIELD_MASK, DETAILS_SKU),
        readPlace((place) =>
          validId(place.id) && (refresh === true || place.id === placeId) &&
          typeof place.displayName?.text === "string" &&
          place.displayName.text.length > 0 &&
          validLatLng(place.location?.latitude, place.location?.longitude)
        ),
      );
      if (!place) return jsonError(NOT_FOUND, 404, "not_found");

      const current = place.currentOpeningHours;
      const regular = place.regularOpeningHours;
      // As places-proxy does for custom foods: explicit current status wins
      // (closed stays closed), regular hours fill in only when it is missing.
      const labelHours = current?.openNow == null ? regular : current;
      const currentOpeningHours = hoursOf(current);
      const regularOpeningHours = hoursOf(regular);
      // Neither status known: "Hours unavailable", and no label that could
      // read as a promise (phone.md P2).
      const hoursKnown = currentOpeningHours !== null ||
        regularOpeningHours !== null;
      return jsonOk({
        place: {
          id: place.id,
          displayName: { text: place.displayName!.text },
          formattedAddress: typeof place.formattedAddress === "string"
            ? place.formattedAddress
            : null,
          location: {
            latitude: place.location!.latitude,
            longitude: place.location!.longitude,
          },
          currentOpeningHours,
          regularOpeningHours,
          hoursLabel: hoursKnown
            ? computeHoursLabel(labelHours, new Date(clock()))
            : null,
          attributions: attributionsOf(place.attributions),
          hoursKnown,
          // Shipped Place decoders read both keys; spots never carry reviews.
          reviews: [],
          highlightedReview: null,
        },
      });
    } catch (error) {
      return failure(error);
    } finally {
      google.flush();
    }
  }

  function failure(error: unknown) {
    // A denial is never "not found" or an empty list.
    if (error instanceof GoogleDenied) return deniedResponse(error, FAILED);
    console.error("spot-proxy: upstream failure");
    return jsonError(FAILED, 502, "upstream_failed");
  }
}
