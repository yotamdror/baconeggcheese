// Shared plumbing for the Google-backed proxies (places, directions, maps,
// geocode). Never log request bodies, provider URLs (they carry the key),
// provider bodies or raw errors: all of them can hold coordinates or secrets.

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
}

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
  url: string;
  init?: RequestInit;
  timeoutMs: number;
}

// `read` decides what the provider answer means. It throws for a failure.
export type Reader<T> = (
  res: Response,
) => Promise<{ outcome: "success" | "empty"; value: T }>;

// One phone request. Every outbound Google call goes through `call`, which
// applies a timeout, refuses redirects and never retries.
export function startGoogle(deps: GoogleDeps, _req: Request) {
  const fetcher = deps.fetcher ?? fetch;
  return {
    async call<T>(spec: CallSpec, read: Reader<T>): Promise<T> {
      let res: Response | undefined;
      try {
        res = await fetcher(spec.url, {
          ...spec.init,
          signal: AbortSignal.timeout(spec.timeoutMs),
          redirect: "error",
        });
        return (await read(res)).value;
      } catch (error) {
        await res?.body?.cancel().catch(() => {});
        throw error;
      }
    },
    flush() {},
  };
}
