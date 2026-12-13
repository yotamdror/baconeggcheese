// Shared plumbing for the Google-backed proxies (places, directions, maps,
// geocode). Never log request bodies, provider URLs (they carry the key),
// provider bodies or raw errors: all of them can hold coordinates or secrets.
import { createService } from "./foodCatalog.ts";
import {
  createGuard,
  GoogleDenied,
  type Guard,
  reserveVia,
  unguarded,
} from "./googleBudget.ts";
import {
  background,
  clientBucket,
  errorClass,
  latencyBucket,
  type MeterEvent,
  type MeterSink,
  meterSink,
  type Operation,
  type Sku,
  statusClass,
} from "./googleMeter.ts";

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-bec-client",
};

// Stable codes shared with the phone. The legacy `error` string stays.
export type ErrorCode =
  | "invalid_request"
  | "not_found"
  | "no_route"
  | "rate_limited"
  | "budget_exhausted"
  | "upstream_failed"
  | "guard_unavailable"
  | "disabled";

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface GoogleDeps {
  googleKey: string;
  // Provider transport and clock (epoch ms), injected by tests.
  fetcher?: Fetcher;
  clock?: () => number;
  // Aggregate counts, written after the response. Optional.
  meter?: MeterSink;
  // Shared spend guard. Absent: only legacy operations may dispatch.
  guard?: Guard;
}

// Service-role access for counters and reservations. index.ts passes env
// values in. Without service configuration there are no counts and the
// guard is unavailable: legacy paths keep working unless failClosed.
export function googleBackend(
  supabaseUrl: string,
  serviceKey: string,
  failClosed = false,
): Pick<GoogleDeps, "meter" | "guard"> {
  try {
    const db = createService(
      supabaseUrl,
      serviceKey,
      (input, init) =>
        fetch(input, {
          ...init,
          signal: AbortSignal.any([
            ...(init?.signal ? [init.signal] : []),
            AbortSignal.timeout(2000),
          ]),
        }),
    );
    return {
      meter: meterSink(db),
      guard: createGuard({ reserve: reserveVia(db), failClosed }),
    };
  } catch {
    console.warn("Google usage counts disabled: no service configuration");
    return { guard: createGuard({ failClosed }) };
  }
}

// 429 for a cap (with Retry-After), 503 for a switch or a broken guard.
// Never an empty or "closed" answer.
export function deniedResponse(denied: GoogleDenied, error: string) {
  return denied.status === 429
    ? jsonError("Too many requests", 429, denied.code, {
      "Retry-After": String(denied.retryAfter),
    })
    : jsonError(error, 503, denied.code);
}

export { GoogleDenied };

export function jsonError(
  error: string,
  status: number,
  code: ErrorCode,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify({ error, code }), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      ...headers,
    },
  });
}

export function jsonOk(body: unknown) {
  return new Response(JSON.stringify(body), {
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

export const preflight = () => new Response("ok", { headers: CORS_HEADERS });

// The per-instance burst filter (_shared/rateLimit.ts) keeps its window.
export const rateLimited = (error = "Too many requests") =>
  jsonError(error, 429, "rate_limited", { "Retry-After": "60" });

// Google requires showing these credits with its data. Forward only the
// two documented strings.
export function attributionsOf(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((a) =>
    typeof a?.provider === "string"
      ? [{
        provider: a.provider as string,
        ...(typeof a.providerUri === "string"
          ? { providerUri: a.providerUri as string }
          : {}),
      }]
      : []
  );
}

export function validLatLng(lat: unknown, lng: unknown): boolean {
  return typeof lat === "number" && typeof lng === "number" &&
    Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

// Reads a small JSON object. Oversized, malformed and non-object bodies
// return null without buffering more than maxBytes.
export async function readJson(
  req: Request,
  maxBytes = 4096,
): Promise<Record<string, unknown> | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) return null;
  const reader = req.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    const body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
    return body && typeof body === "object" && !Array.isArray(body)
      ? body
      : null;
  } catch {
    return null;
  }
}

export interface CallSpec {
  sku: Sku;
  operation: Operation;
  url: string;
  init?: RequestInit;
  timeoutMs: number;
}

// `read` decides what the provider answer means. It throws for a failure.
export type Reader<T> = (
  res: Response,
) => Promise<{ outcome: "success" | "empty"; value: T }>;

// One phone request. Every outbound Google call goes through `call`, which
// reserves a unit immediately before the fetch, applies a timeout, refuses
// redirects, never retries and counts the attempt and its outcome (or the
// denial). `flush` hands the counts to the meter in the background.
export function startGoogle(deps: GoogleDeps, req: Request) {
  const fetcher = deps.fetcher ?? fetch;
  const guard = deps.guard ?? unguarded;
  const clock = deps.clock ?? Date.now;
  const client = clientBucket(req);
  const events: MeterEvent[] = [];
  return {
    async call<T>(spec: CallSpec, read: Reader<T>): Promise<T> {
      const labels = { sku: spec.sku, operation: spec.operation, client };
      try {
        await guard(spec.sku, spec.operation);
      } catch (error) {
        events.push({
          ...labels,
          outcome: "denied",
          status_class: "none",
          latency: "none",
        });
        throw error;
      }
      events.push({
        ...labels,
        outcome: "attempt",
        status_class: "none",
        latency: "none",
      });
      const started = clock();
      let res: Response | undefined;
      try {
        res = await fetcher(spec.url, {
          ...spec.init,
          signal: AbortSignal.timeout(spec.timeoutMs),
          redirect: "error",
        });
        const { outcome, value } = await read(res);
        events.push({
          ...labels,
          outcome,
          status_class: statusClass(res.status),
          latency: latencyBucket(clock() - started),
        });
        return value;
      } catch (error) {
        events.push({
          ...labels,
          outcome: "failure",
          status_class: res ? statusClass(res.status) : errorClass(error),
          latency: latencyBucket(clock() - started),
        });
        await res?.body?.cancel().catch(() => {});
        throw error;
      }
    },
    flush() {
      const meter = deps.meter;
      if (meter && events.length) {
        const batch = events.splice(0);
        background(() => meter(batch));
      }
    },
  };
}
