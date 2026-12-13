// deno test supabase/functions/_shared/routeToken_test.ts
import assert from "node:assert/strict";
import {
  canonicalEndpoints,
  MAX_ROUTE_TOKEN_LENGTH,
  signRouteToken,
  verifyRouteToken,
} from "./routeToken.ts";

const SECRET = "test-route-secret-0123456789abcdef0123456789";
const NOW = Date.UTC(2026, 11, 13, 17, 0, 0);
const POLYLINE = "a~l~Fjk~uOw|@\\_?";
const ends = {
  originLat: 40.7484,
  originLng: -73.9857,
  destLat: 40.7516,
  destLng: -73.9834,
};

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_")
    .replace(/=+$/, "");

// Signs an arbitrary payload with the real secret, to prove the verifier
// checks more than the signature.
async function forge(payload: unknown, secret = SECRET) {
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  return `${body}.${b64url(new Uint8Array(sig))}`;
}

Deno.test("canonical endpoints use six fixed decimals and no negative zero", () => {
  assert.deepEqual(canonicalEndpoints(ends), {
    o: "40.748400,-73.985700",
    d: "40.751600,-73.983400",
  });
  assert.deepEqual(
    canonicalEndpoints({
      originLat: -0,
      originLng: -0.0000001,
      destLat: 0.0000004,
      destLng: 180,
    }),
    { o: "0.000000,0.000000", d: "0.000000,180.000000" },
  );
});

Deno.test("a token round-trips for its endpoints within five minutes", async () => {
  const token = await signRouteToken(SECRET, ends, POLYLINE, NOW);
  assert(token);
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  assert.equal(await verifyRouteToken(SECRET, token, ends, NOW), POLYLINE);
  assert.equal(
    await verifyRouteToken(SECRET, token, ends, NOW + 299_999),
    POLYLINE,
  );
  assert.equal(
    await verifyRouteToken(SECRET, token, ends, NOW + 300_000),
    null,
  );
  // The same endpoints after six decimals still match.
  assert.equal(
    await verifyRouteToken(
      SECRET,
      token,
      { ...ends, originLat: 40.74840000001 },
      NOW,
    ),
    POLYLINE,
  );
  for (
    const other of [
      { ...ends, originLat: 40.748401 },
      { ...ends, originLng: -73.985701 },
      { ...ends, destLat: 40.7515 },
      { ...ends, destLng: -73.9833 },
      // Swapped origin and destination.
      {
        originLat: ends.destLat,
        originLng: ends.destLng,
        destLat: ends.originLat,
        destLng: ends.originLng,
      },
    ]
  ) {
    assert.equal(await verifyRouteToken(SECRET, token, other, NOW), null);
  }
});

Deno.test("tampered, foreign, malformed and oversized tokens are rejected", async () => {
  const token = (await signRouteToken(SECRET, ends, POLYLINE, NOW))!;
  const [body, sig] = token.split(".");
  const flip = (s: string, i: number) =>
    s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
  const bad: unknown[] = [
    `${flip(body, 5)}.${sig}`,
    `${body}.${flip(sig, 0)}`,
    `${body}.${flip(sig, 42)}`, // non-canonical trailing bits or a new MAC
    `${body}x.${sig}`,
    `${body}.${sig}.`,
    `${body}`,
    `.${sig}`,
    `${body}.${sig}=`,
    ` ${token}`,
    token.replace(".", "+"),
    "",
    null,
    42,
    { token },
    "a".repeat(MAX_ROUTE_TOKEN_LENGTH + 1),
    await signRouteToken(SECRET + "-other", ends, POLYLINE, NOW),
  ];
  for (const candidate of bad) {
    assert.equal(
      await verifyRouteToken(SECRET, candidate, ends, NOW),
      null,
      String(candidate).slice(0, 40),
    );
  }
  // A missing or short secret accepts nothing.
  for (const secret of [undefined, "", "short"]) {
    assert.equal(await verifyRouteToken(secret, token, ends, NOW), null);
  }
});

Deno.test("the signed payload itself must be current, version 1 and a polyline", async () => {
  const good = {
    v: 1,
    o: "40.748400,-73.985700",
    d: "40.751600,-73.983400",
    exp: NOW / 1000 + 300,
    p: POLYLINE,
  };
  assert.equal(
    await verifyRouteToken(SECRET, await forge(good), ends, NOW),
    POLYLINE,
  );
  const bad = [
    { ...good, v: 2 },
    { ...good, v: "1" },
    { ...good, o: "40.7484,-73.9857" },
    { ...good, exp: NOW / 1000 },
    { ...good, exp: NOW / 1000 + 300.5 },
    { ...good, exp: String(NOW / 1000 + 300) },
    { ...good, exp: NOW / 1000 + 3600 }, // longer life than any issued token
    { ...good, p: "" },
    { ...good, p: "has space" },
    { ...good, p: 7 },
    [good],
    "token",
    null,
  ];
  for (const payload of bad) {
    assert.equal(
      await verifyRouteToken(SECRET, await forge(payload), ends, NOW),
      null,
      JSON.stringify(payload).slice(0, 60),
    );
  }
});

Deno.test("signing gives up quietly instead of failing the route", async () => {
  for (const secret of [undefined, "", "x".repeat(31)]) {
    assert.equal(await signRouteToken(secret, ends, POLYLINE, NOW), null);
  }
  for (const polyline of [undefined, null, "", "a b", "é", 5]) {
    assert.equal(await signRouteToken(SECRET, ends, polyline, NOW), null);
  }
  assert.equal(await signRouteToken(SECRET, ends, POLYLINE, NaN), null);
  // Base64 grows the payload by a third: ~12.2k polyline characters fit.
  const fits = await signRouteToken(SECRET, ends, "?".repeat(12_000), NOW);
  assert(fits && fits.length <= MAX_ROUTE_TOKEN_LENGTH);
  assert.equal(
    await signRouteToken(SECRET, ends, "?".repeat(12_400), NOW),
    null,
  );
  assert.equal(
    await signRouteToken(
      SECRET,
      ends,
      "?".repeat(MAX_ROUTE_TOKEN_LENGTH + 1),
      NOW,
    ),
    null,
  );
});
