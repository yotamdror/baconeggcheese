// Signed route envelope (docs/lower-costs/google.md G3). directions-proxy v2
// signs the walking route it just fetched; maps-proxy v2 draws that exact
// route on its one Static Maps call instead of asking Google for it again.
//
// Format: base64url(JSON payload) "." base64url(HMAC-SHA256(secret, the
// first part)). The payload binds the format version, both endpoints in a
// fixed six-decimal encoding, an expiry and the encoded overview polyline.
// It carries no API key. Treat it as sensitive route data: never log a
// token, its polyline or its endpoints.

export const ROUTE_TOKEN_FORMAT = 1;
export const ROUTE_TOKEN_TTL_SECONDS = 300;
export const MAX_ROUTE_TOKEN_LENGTH = 16 * 1024;
// A shorter ROUTE_TOKEN_SECRET counts as missing: no token is issued or
// accepted. Generate one with `openssl rand -base64 48`.
export const MIN_ROUTE_TOKEN_SECRET_LENGTH = 32;
// Isolates' clocks may differ slightly; a token never claims more life
// than this past the verifier's clock.
const CLOCK_SKEW_SECONDS = 60;

export interface RouteEndpoints {
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
}

interface Payload {
  v: number;
  o: string;
  d: string;
  exp: number;
  p: string;
}

const SIGNATURE_LENGTH = 43; // 32 bytes, unpadded base64url
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
// Encoded polylines use the printable characters 63 ("?") to 126 ("~").
const POLYLINE = /^[\x3f-\x7e]+$/;

// One canonical text for a coordinate (~11 cm). A rounded negative zero is
// written as zero so both sides always agree.
function coordinate(value: number) {
  const text = value.toFixed(6);
  return /^-0\.0+$/.test(text) ? text.slice(1) : text;
}

export function canonicalEndpoints(e: RouteEndpoints) {
  return {
    o: `${coordinate(e.originLat)},${coordinate(e.originLng)}`,
    d: `${coordinate(e.destLat)},${coordinate(e.destLng)}`,
  };
}

export const usableSecret = (secret: string | undefined): secret is string =>
  typeof secret === "string" &&
  secret.length >= MIN_ROUTE_TOKEN_SECRET_LENGTH;

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(
      text.replace(/-/g, "+").replace(/_/g, "/") +
        "===".slice((text.length + 3) % 4),
    );
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

let cachedKey: { secret: string; key: Promise<CryptoKey> } | null = null;
function hmacKey(secret: string) {
  if (cachedKey?.secret !== secret) {
    cachedKey = {
      secret,
      key: crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
      ),
    };
  }
  return cachedKey.key;
}

// Null when the secret is missing or short, the polyline is missing or not
// an encoded polyline, or the token would exceed MAX_ROUTE_TOKEN_LENGTH.
// The caller then returns its route without a token; signing never fails a
// route.
export async function signRouteToken(
  secret: string | undefined,
  endpoints: RouteEndpoints,
  polyline: unknown,
  nowMs: number,
): Promise<string | null> {
  if (!usableSecret(secret)) return null;
  if (typeof polyline !== "string" || !POLYLINE.test(polyline)) return null;
  // Base64 grows the payload by a third; skip work that cannot fit.
  if (polyline.length > MAX_ROUTE_TOKEN_LENGTH) return null;
  if (!Number.isFinite(nowMs)) return null;
  try {
    const payload: Payload = {
      v: ROUTE_TOKEN_FORMAT,
      ...canonicalEndpoints(endpoints),
      exp: Math.floor(nowMs / 1000) + ROUTE_TOKEN_TTL_SECONDS,
      p: polyline,
    };
    const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
    if (body.length + 1 + SIGNATURE_LENGTH > MAX_ROUTE_TOKEN_LENGTH) {
      return null;
    }
    const signature = await crypto.subtle.sign(
      "HMAC",
      await hmacKey(secret),
      encoder.encode(body),
    );
    return `${body}.${toBase64Url(new Uint8Array(signature))}`;
  } catch {
    return null;
  }
}

// The signed polyline when `token` is a well-formed, unexpired token from
// this server for exactly these endpoints; otherwise null. The signature is
// checked with crypto.subtle.verify (constant time) before the payload is
// parsed.
export async function verifyRouteToken(
  secret: string | undefined,
  token: unknown,
  endpoints: RouteEndpoints,
  nowMs: number,
): Promise<string | null> {
  if (!usableSecret(secret)) return null;
  if (
    typeof token !== "string" || token.length > MAX_ROUTE_TOKEN_LENGTH ||
    !TOKEN_SHAPE.test(token)
  ) return null;
  const [body, signaturePart] = token.split(".");
  const signature = fromBase64Url(signaturePart);
  // Only the canonical spelling of the signature is accepted.
  if (!signature || toBase64Url(signature) !== signaturePart) return null;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      signature,
      encoder.encode(body),
    );
    if (!valid) return null;
    const bytes = fromBase64Url(body);
    if (!bytes) return null;
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as Partial<
      Payload
    >;
    const expected = canonicalEndpoints(endpoints);
    const nowSeconds = nowMs / 1000;
    if (
      payload?.v !== ROUTE_TOKEN_FORMAT ||
      payload.o !== expected.o || payload.d !== expected.d ||
      !Number.isInteger(payload.exp) || !(nowSeconds < payload.exp!) ||
      payload.exp! >
        nowSeconds + ROUTE_TOKEN_TTL_SECONDS + CLOCK_SKEW_SECONDS ||
      typeof payload.p !== "string" || !POLYLINE.test(payload.p)
    ) return null;
    return payload.p;
  } catch {
    return null;
  }
}
