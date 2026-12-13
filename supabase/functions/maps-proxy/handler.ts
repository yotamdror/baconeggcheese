import { checkRateLimit } from "../_shared/rateLimit.ts";
import {
  CORS_HEADERS,
  deniedResponse,
  GoogleDenied,
  type GoogleDeps,
  jsonError,
  preflight,
  rateLimited,
  type Reader,
  readJson,
  startGoogle,
  validLatLng,
} from "../_shared/google.ts";
import { directionsUrl, readDirections } from "../directions-proxy/handler.ts";

const STATIC_URL = "https://maps.googleapis.com/maps/api/staticmap";
const MISSING =
  "Missing required fields: originLat, originLng, destLat, destLng, colorHex";
const FAILED = "Internal server error";

// Dark MTA-inspired map style
const MAP_STYLES = [
  "feature:all|element:geometry|color:0x0d0f14",
  "feature:all|element:labels|visibility:off",
  "feature:road|element:geometry|color:0x1c2130",
  "feature:road.arterial|element:geometry|color:0x242b3d",
  "feature:road.highway|element:geometry|color:0x2c3550",
  "feature:water|element:geometry|color:0x080b10",
  "feature:transit.line|element:geometry|color:0x1a1f2e",
  "feature:landscape|element:geometry|color:0x0d0f14",
  "feature:poi|visibility:off",
];

interface MapRequest {
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
  color: string;
}

// size=342x130 + scale=2 → 684x260px retina tile
export function staticMapUrl(m: MapRequest, polyline: string, key: string) {
  let url = STATIC_URL +
    `?size=342x130&scale=2` +
    `&markers=color:0x${m.color}|${m.destLat},${m.destLng}` +
    `&markers=color:0xffffff|size:tiny|${m.originLat},${m.originLng}`;
  if (polyline) {
    url += `&path=color:0x${m.color}FF|weight:3|enc:${
      encodeURIComponent(polyline)
    }`;
  }
  return url +
    MAP_STYLES.map((s) => `&style=${encodeURIComponent(s)}`).join("") +
    `&key=${encodeURIComponent(key)}`;
}

const readPolyline: Reader<string> = async (res) => {
  const { route } = await readDirections(res);
  const points = route?.overview_polyline?.points;
  return typeof points === "string" && points
    ? { outcome: "success", value: points }
    : { outcome: "empty", value: "" };
};

const readImage: Reader<{ bytes: ArrayBuffer; type: string }> = async (
  res,
) => {
  if (!res.ok) throw new Error("Static Maps API error");
  const type = res.headers.get("Content-Type") ?? "image/png";
  return {
    outcome: "success",
    value: { bytes: await res.arrayBuffer(), type },
  };
};

// Legacy maps: one walking Directions call for the polyline, then one Static
// Maps tile. A failed route still returns a marker-only tile.
export function createMapsHandler(deps: GoogleDeps & { timeoutMs?: number }) {
  return async (req: Request) => {
    if (req.method === "OPTIONS") return preflight();
    if (req.method !== "POST") {
      return jsonError("Use POST", 405, "invalid_request");
    }
    if (!checkRateLimit(req, 15)) return rateLimited();

    const { originLat, originLng, destLat, destLng, colorHex } =
      await readJson(req) ?? {};
    if (
      originLat == null || originLng == null || destLat == null ||
      destLng == null || !colorHex
    ) {
      return jsonError(MISSING, 400, "invalid_request");
    }
    if (!validLatLng(originLat, originLng) || !validLatLng(destLat, destLng)) {
      return jsonError("Invalid coordinates", 400, "invalid_request");
    }
    if (
      typeof colorHex !== "string" || !/^#?[0-9a-fA-F]{3,6}$/.test(colorHex)
    ) {
      return jsonError("Invalid colorHex", 400, "invalid_request");
    }
    if (!deps.googleKey) return jsonError(FAILED, 503, "disabled");

    const request = {
      originLat,
      originLng,
      destLat,
      destLng,
      color: colorHex.replace("#", ""),
    } as MapRequest;
    const timeoutMs = deps.timeoutMs ?? 8000;
    const google = startGoogle(deps, req);
    try {
      let polyline = "";
      try {
        polyline = await google.call({
          sku: "directions",
          operation: "maps_legacy",
          url: directionsUrl(request, deps.googleKey),
          timeoutMs,
        }, readPolyline);
      } catch {
        // No route (failed, or denied by the guard): a marker-only map.
        // The tile is reserved and guarded on its own below.
      }
      const image = await google.call({
        sku: "static_maps",
        operation: "maps_legacy",
        url: staticMapUrl(request, polyline, deps.googleKey),
        timeoutMs,
      }, readImage);
      return new Response(image.bytes, {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": image.type,
          "Cache-Control": "public, max-age=300",
        },
      });
    } catch (error) {
      if (error instanceof GoogleDenied) return deniedResponse(error, FAILED);
      console.error("maps-proxy: upstream failure");
      return jsonError(FAILED, 502, "upstream_failed");
    } finally {
      google.flush();
    }
  };
}
