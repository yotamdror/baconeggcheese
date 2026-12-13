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

const SEARCH_TEXT_URL = "https://places.googleapis.com/v1/places:searchText";
const FAILED = "Internal server error";

// Bias results toward Manhattan — this is a NYC-only app.
const MANHATTAN_CENTER = { latitude: 40.78, longitude: -73.97 };
const BIAS_RADIUS_METERS = 12_000;
const MAX_QUERY_LENGTH = 200;

export const GEOCODE_FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.location",
  "places.attributions",
].join(",");
const GEOCODE_SKU = placesSku("searchText", GEOCODE_FIELD_MASK);

interface Result {
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  placeId?: string;
  attributions: { provider: string; providerUri?: string }[];
}

const readResults: Reader<Result[]> = async (res) => {
  if (!res.ok) throw new Error("Places API error");
  const { places = [] } = await res.json() ?? {};
  if (!Array.isArray(places)) throw new Error("Invalid Places API response");
  const results = places.flatMap((place): Result[] => {
    const location = place?.location;
    if (
      typeof location?.latitude !== "number" ||
      typeof location?.longitude !== "number"
    ) return [];
    return [{
      name: place.displayName?.text ?? "",
      address: place.formattedAddress ?? "",
      latitude: location.latitude,
      longitude: location.longitude,
      // Additive for new apps. Old decoders ignore unknown keys.
      ...(typeof place.id === "string" && place.id
        ? { placeId: place.id }
        : {}),
      attributions: attributionsOf(place.attributions),
    }];
  });
  return { outcome: results.length ? "success" : "empty", value: results };
};

export function createGeocodeHandler(
  deps: GoogleDeps & { timeoutMs?: number },
) {
  return async (req: Request) => {
    if (req.method === "OPTIONS") return preflight();
    if (req.method !== "POST") {
      return jsonError("Use POST", 405, "invalid_request");
    }
    if (!checkRateLimit(req, 20)) return rateLimited();

    const { query } = await readJson(req) ?? {};
    if (typeof query !== "string") {
      return jsonError("Missing required field: query", 400, "invalid_request");
    }
    const trimmed = query.trim().slice(0, MAX_QUERY_LENGTH);
    if (!trimmed) return jsonOk({ results: [] });
    if (!deps.googleKey) return jsonError(FAILED, 503, "disabled");

    const google = startGoogle(deps, req);
    try {
      const results = await google.call({
        sku: GEOCODE_SKU,
        operation: "geocode",
        url: SEARCH_TEXT_URL,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": deps.googleKey,
            "X-Goog-FieldMask": GEOCODE_FIELD_MASK,
          },
          body: JSON.stringify({
            textQuery: trimmed,
            locationBias: {
              circle: { center: MANHATTAN_CENTER, radius: BIAS_RADIUS_METERS },
            },
            maxResultCount: 5,
            languageCode: "en",
            regionCode: "US",
          }),
        },
        timeoutMs: deps.timeoutMs ?? 8000,
      }, readResults);
      return jsonOk({ results });
    } catch (error) {
      if (error instanceof GoogleDenied) return deniedResponse(error, FAILED);
      console.error("geocode-proxy: upstream failure");
      return jsonError(FAILED, 502, "upstream_failed");
    } finally {
      google.flush();
    }
  };
}
