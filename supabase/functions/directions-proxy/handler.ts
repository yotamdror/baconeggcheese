import { checkRateLimit } from "../_shared/rateLimit.ts";
import {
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
import { signRouteToken } from "../_shared/routeToken.ts";

const DIRECTIONS_URL = "https://maps.googleapis.com/maps/api/directions/json";
const MISSING =
  "Missing required fields: originLat, originLng, destLat, destLng";
const FAILED = "Internal server error";

// Manhattan avenues run ~29° west of true north
const MANHATTAN_GRID_OFFSET = 29;

export interface Step {
  start_location: { lat: number; lng: number };
  end_location: { lat: number; lng: number };
  distance: { value: number };
}

interface Endpoints {
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
}

// Legacy walking Directions URL. Shared with maps-proxy's legacy route.
// The key travels in the query string, so the URL is never logged.
export function directionsUrl(e: Endpoints, key: string) {
  return DIRECTIONS_URL +
    `?origin=${e.originLat},${e.originLng}` +
    `&destination=${e.destLat},${e.destLng}` +
    `&mode=walking` +
    `&key=${encodeURIComponent(key)}`;
}

// Directions reports most failures inside a 200 body. Only a missing route
// is an empty answer. Denied, over-quota and malformed answers are failures.
export async function readDirections(res: Response) {
  if (!res.ok) throw new Error("Directions API error");
  const data = await res.json();
  const status = data?.status;
  const route = data?.routes?.[0];
  if (route?.legs?.[0]) return { route, status };
  if (status === "OK" || status === "ZERO_RESULTS" || status === "NOT_FOUND") {
    return { route: null, status };
  }
  throw new Error("Directions API error");
}

// Minutes and blocks for one leg. Shared by the legacy and v2 answers.
function summarizeLeg(leg: { duration: { value: number }; steps?: Step[] }) {
  const durationMinutes = Math.max(1, Math.round(leg.duration.value / 60));
  const blockDescription = buildBlockDescription(leg.steps ?? []);
  if (!Number.isFinite(durationMinutes)) {
    throw new Error("Directions API error");
  }
  return { durationMinutes, blockDescription };
}

const readLegacyRoute: Reader<
  { durationMinutes: number; blockDescription: string } | null
> = async (res) => {
  const { route } = await readDirections(res);
  if (!route) return { outcome: "empty", value: null };
  return { outcome: "success", value: summarizeLeg(route.legs[0]) };
};

interface WalkRoute {
  durationMinutes: number;
  blockDescription: string;
  warnings: string[];
  copyrights: string;
  polyline: string;
}

// v2 also forwards the route's warnings and copyrights (Google requires
// showing them with the route) and keeps the polyline for the token.
const readWalkRoute: Reader<WalkRoute | null> = async (res) => {
  const { route } = await readDirections(res);
  if (!route) return { outcome: "empty", value: null };
  const { durationMinutes, blockDescription } = summarizeLeg(route.legs[0]);
  const points = route.overview_polyline?.points;
  return {
    outcome: "success",
    value: {
      durationMinutes,
      blockDescription,
      warnings: Array.isArray(route.warnings)
        ? route.warnings.filter((w: unknown) =>
          typeof w === "string" && w.length > 0
        )
        : [],
      copyrights: typeof route.copyrights === "string" ? route.copyrights : "",
      polyline: typeof points === "string" ? points : "",
    },
  };
};

export interface DirectionsDeps extends GoogleDeps {
  timeoutMs?: number;
  // Server-only HMAC secret for v2 route tokens. Missing or short: v2
  // routes are returned without a token.
  routeTokenSecret?: string;
}

export function createDirectionsHandler(deps: DirectionsDeps) {
  const clock = deps.clock ?? Date.now;
  return async (req: Request) => {
    if (req.method === "OPTIONS") return preflight();
    if (req.method !== "POST") {
      return jsonError("Use POST", 405, "invalid_request");
    }
    if (!checkRateLimit(req, 20)) return rateLimited();

    const body = await readJson(req);
    // A body naming any version is v2 or nothing: never fall back to v1.
    if (body && body.version !== undefined) return walkRoute(body, req);

    const { originLat, originLng, destLat, destLng } = body ?? {};
    if (
      originLat == null || originLng == null || destLat == null ||
      destLng == null
    ) {
      return jsonError(MISSING, 400, "invalid_request");
    }
    if (!validLatLng(originLat, originLng) || !validLatLng(destLat, destLng)) {
      return jsonError("Invalid coordinates", 400, "invalid_request");
    }
    if (!deps.googleKey) return jsonError(FAILED, 503, "disabled");

    const endpoints = { originLat, originLng, destLat, destLng } as Endpoints;
    const google = startGoogle(deps, req);
    try {
      const result = await google.call({
        sku: "directions",
        operation: "directions_legacy",
        url: directionsUrl(endpoints, deps.googleKey),
        timeoutMs: deps.timeoutMs ?? 8000,
      }, readLegacyRoute);
      if (!result) return jsonError("No route found", 404, "no_route");
      return jsonOk(result);
    } catch (error) {
      if (error instanceof GoogleDenied) return deniedResponse(error, FAILED);
      console.error("directions-proxy: upstream failure");
      return jsonError(FAILED, 502, "upstream_failed");
    } finally {
      google.flush();
    }
  };

  // v2: one walking route (operation walk_route) plus a short-lived signed
  // token the map tile can draw without a second Directions call.
  async function walkRoute(body: Record<string, unknown>, req: Request) {
    if (body.version !== 2) {
      return jsonError("Unsupported version", 400, "invalid_request");
    }
    const { originLat, originLng, destLat, destLng } = body;
    if (
      originLat == null || originLng == null || destLat == null ||
      destLng == null
    ) {
      return jsonError(MISSING, 400, "invalid_request");
    }
    if (!validLatLng(originLat, originLng) || !validLatLng(destLat, destLng)) {
      return jsonError("Invalid coordinates", 400, "invalid_request");
    }
    if (!deps.googleKey) return jsonError(FAILED, 503, "disabled");

    const endpoints = { originLat, originLng, destLat, destLng } as Endpoints;
    const google = startGoogle(deps, req);
    try {
      const route = await google.call({
        sku: "directions",
        operation: "walk_route",
        url: directionsUrl(endpoints, deps.googleKey),
        timeoutMs: deps.timeoutMs ?? 8000,
      }, readWalkRoute);
      if (!route) return jsonError("No route found", 404, "no_route");
      const routeToken = await signRouteToken(
        deps.routeTokenSecret,
        endpoints,
        route.polyline,
        clock(),
      );
      return jsonOk({
        version: 2,
        durationMinutes: route.durationMinutes,
        blockDescription: route.blockDescription,
        warnings: route.warnings,
        copyrights: route.copyrights,
        ...(routeToken ? { routeToken } : {}),
      });
    } catch (error) {
      if (error instanceof GoogleDenied) return deniedResponse(error, FAILED);
      console.error("directions-proxy: upstream failure");
      return jsonError(FAILED, 502, "upstream_failed");
    } finally {
      google.flush();
    }
  }
}

function computeBearing(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const lat1R = lat1 * Math.PI / 180;
  const lat2R = lat2 * Math.PI / 180;
  const y = Math.sin(dLng) * Math.cos(lat2R);
  const x = Math.cos(lat1R) * Math.sin(lat2R) -
    Math.sin(lat1R) * Math.cos(lat2R) * Math.cos(dLng);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

// Decomposes walking steps into uptown/downtown blocks and crosstown avenues
// using vector projection onto the Manhattan street grid.
// Keep in step with the 29° grid in BEC/BEC/Models.swift.
export function buildBlockDescription(steps: Step[]): string {
  let nsMeters = 0; // positive = uptown
  let ewMeters = 0; // positive = east

  for (const step of steps) {
    const bearing = computeBearing(
      step.start_location.lat,
      step.start_location.lng,
      step.end_location.lat,
      step.end_location.lng,
    );
    // Rotate so 0° aligns with "uptown" along Manhattan avenues
    const gridRad = ((bearing - MANHATTAN_GRID_OFFSET + 360) % 360) * Math.PI /
      180;
    const dist = step.distance.value;
    nsMeters += Math.cos(gridRad) * dist;
    ewMeters += Math.sin(gridRad) * dist;
  }

  const nsBlocks = Math.round(Math.abs(nsMeters) / 80);
  const ewAvenues = Math.round(Math.abs(ewMeters) / 274);
  const nsDir = nsMeters >= 0 ? "uptown" : "downtown";
  const ewDir = ewMeters >= 0 ? "east" : "west";

  const words = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
    "twenty",
  ];
  const word = (n: number) => n < words.length ? words[n] : `${n}`;

  const nsStr = nsBlocks > 0
    ? `${word(nsBlocks)} ${nsBlocks === 1 ? "block" : "blocks"} ${nsDir}`
    : null;
  const ewStr = ewAvenues > 0
    ? `${word(ewAvenues)} ${ewAvenues === 1 ? "avenue" : "avenues"} ${ewDir}`
    : null;

  const parts = [nsStr, ewStr].filter(Boolean);
  if (parts.length === 0) return "right here";
  return parts.join("\n");
}
