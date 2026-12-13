// deno test supabase/functions/maps-proxy/handler_test.ts
import assert from "node:assert/strict";
import { createMapsHandler } from "./handler.ts";
import {
  captureConsole,
  DISABLED,
  EXHAUSTED,
  guardSpy,
  hang,
  meterSpy,
  post,
  recorder,
  SECRET_BODY,
  SECRETS,
} from "../_shared/testing.ts";
import {
  MAX_ROUTE_TOKEN_LENGTH,
  signRouteToken,
} from "../_shared/routeToken.ts";

const body = {
  originLat: 40.7484,
  originLng: -73.9857,
  destLat: 40.7516,
  destLng: -73.9834,
  colorHex: "#E8A33D",
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const ROUTE = {
  status: "OK",
  routes: [{ legs: [{}], overview_polyline: { points: "a~l~Fjk~uOw|@" } }],
};

type Respond = Parameters<typeof recorder>[0];
const isDirections = (url: string) => url.includes("/directions/");
const png = () =>
  new Response(PNG, { headers: { "Content-Type": "image/png" } });

function handler(
  directions: Respond,
  tile: Respond = png,
  options: { googleKey?: string; timeoutMs?: number } = {},
) {
  const { fetcher, calls } = recorder((url, init) =>
    isDirections(url) ? directions(url, init) : tile(url, init)
  );
  const { meter, summary } = meterSpy();
  const handle = createMapsHandler({
    googleKey: "test-google-key",
    fetcher,
    meter,
    ...options,
  });
  return { handle, calls, summary };
}

Deno.test("legacy map: one route for the polyline, then one Static Maps tile", async () => {
  const { handle, calls } = handler(() => Response.json(ROUTE));
  const res = await handle(post(body));
  assert.equal(res.status, 200);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
  assert.equal(res.headers.get("Content-Type"), "image/png");
  // A route preview is never shared or kept (google.md G3).
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal(calls.length, 2);
  const [route, tile] = calls.map((c) => new URL(c.url));
  assert.equal(route.pathname, "/maps/api/directions/json");
  assert.equal(route.searchParams.get("mode"), "walking");
  assert.equal(tile.pathname, "/maps/api/staticmap");
  assert.equal(tile.searchParams.get("size"), "342x130");
  assert.equal(tile.searchParams.get("scale"), "2");
  assert.deepEqual(tile.searchParams.getAll("markers"), [
    "color:0xE8A33D|40.7516,-73.9834",
    "color:0xffffff|size:tiny|40.7484,-73.9857",
  ]);
  assert.equal(
    tile.searchParams.get("path"),
    "color:0xE8A33DFF|weight:3|enc:a~l~Fjk~uOw|@",
  );
  assert.equal(tile.searchParams.getAll("style").length, 9);
  assert.equal(tile.searchParams.get("key"), "test-google-key");
  for (const call of calls) {
    assert.equal(call.init.redirect, "error");
    assert(call.init.signal instanceof AbortSignal);
  }
});

Deno.test("a failed or empty route still returns a marker-only tile", async () => {
  const routes: Respond[] = [
    () => Response.json({ status: "ZERO_RESULTS", routes: [] }),
    () => new Response(SECRET_BODY, { status: 500 }),
    () => {
      throw new TypeError("network");
    },
    hang,
  ];
  for (const route of routes) {
    const { handle, calls } = handler(route, png, { timeoutMs: 10 });
    const { result, lines } = await captureConsole(() => handle(post(body)));
    assert.equal(result.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(new URL(calls[1].url).searchParams.get("path"), null);
    for (const secret of SECRETS) assert(!lines.join().includes(secret));
  }
});

Deno.test("tile failures are 502 without logging provider bodies or URLs", async () => {
  const tiles: Respond[] = [
    () => new Response(SECRET_BODY, { status: 403 }),
    () => {
      throw new TypeError(
        "error sending request for url (https://maps.googleapis.com/maps/api/staticmap?key=AIzaSyFAKE-SECRET-0000)",
      );
    },
    hang,
  ];
  for (const tile of tiles) {
    const { handle, calls } = handler(
      () => Response.json(ROUTE),
      tile,
      { timeoutMs: 10 },
    );
    const { result, lines } = await captureConsole(() => handle(post(body)));
    assert.equal(result.status, 502);
    const text = await result.text();
    assert.deepEqual(JSON.parse(text), {
      error: "Internal server error",
      code: "upstream_failed",
    });
    assert.equal(calls.length, 2, "no automatic paid retries");
    for (const secret of SECRETS) {
      assert(!lines.join("\n").includes(secret), `logged ${secret}`);
      assert(!text.includes(secret));
    }
  }
});

Deno.test("invalid input and a missing key never reach Google", async () => {
  const { handle, calls } = handler(() => Response.json(ROUTE));
  const missing =
    "Missing required fields: originLat, originLng, destLat, destLng, colorHex";
  const cases: [unknown, string][] = [
    [{ ...body, colorHex: undefined }, missing],
    [{ ...body, colorHex: "" }, missing],
    [{ ...body, originLng: undefined }, missing],
    ["{", missing],
    [{ ...body, originLat: 100 }, "Invalid coordinates"],
    [{ ...body, destLat: "40" }, "Invalid coordinates"],
    [{ ...body, colorHex: "red" }, "Invalid colorHex"],
    [{ ...body, colorHex: "#1234567" }, "Invalid colorHex"],
    [{ ...body, colorHex: 123456 }, "Invalid colorHex"],
    [{ ...body, colorHex: "fff|path:enc" }, "Invalid colorHex"],
  ];
  for (const [input, error] of cases) {
    const res = await handle(post(input));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error, code: "invalid_request" });
  }
  assert.equal((await handle(new Request("https://t.invalid"))).status, 405);
  const keyless = handler(() => Response.json(ROUTE), png, { googleKey: "" });
  assert.equal((await keyless.handle(post(body))).status, 503);
  assert.equal(calls.length + keyless.calls.length, 0);
});

Deno.test("meters the legacy route and tile as two separate SKUs", async () => {
  const ok = handler(() => Response.json(ROUTE));
  await ok.handle(post(body));
  assert.deepEqual(ok.summary(), [
    "directions maps_legacy legacy attempt",
    "directions maps_legacy legacy success",
    "static_maps maps_legacy legacy attempt",
    "static_maps maps_legacy legacy success",
  ]);
  const noRoute = handler(() => new Response("x", { status: 500 }));
  await noRoute.handle(post(body, { "x-bec-client": "2" }));
  assert.deepEqual(noRoute.summary(), [
    "directions maps_legacy v2 attempt",
    "directions maps_legacy v2 failure",
    "static_maps maps_legacy v2 attempt",
    "static_maps maps_legacy v2 success",
  ]);
  const invalid = handler(() => Response.json(ROUTE));
  await invalid.handle(post({ ...body, colorHex: "nope" }));
  assert.deepEqual(invalid.summary(), []);
});

// ----- v2: exactly one Static Maps call, the route only from a token -----

const SECRET = "test-route-secret-0123456789abcdef0123456789";
const NOW = Date.UTC(2026, 11, 13, 17, 0, 0);
const POLYLINE = "a~l~Fjk~uOw|@SECRETPOLYLINE";
const ends = {
  originLat: 40.7484,
  originLng: -73.9857,
  destLat: 40.7516,
  destLng: -73.9834,
};
const v2 = { version: 2, ...ends, colorHex: "E8A33D" };
const tokenFor = async (
  polyline = POLYLINE,
  at = NOW,
  endpoints = ends,
  secret = SECRET,
) => (await signRouteToken(secret, endpoints, polyline, at))!;

function v2Maps(
  options: {
    tile?: Respond;
    guard?: ReturnType<typeof guardSpy>;
    routeTokenSecret?: string;
    clock?: () => number;
    googleKey?: string;
    timeoutMs?: number;
  } = {},
) {
  const { fetcher, calls } = recorder((url, init) =>
    isDirections(url) ? Response.json(ROUTE) : (options.tile ?? png)(url, init)
  );
  const { meter, summary } = meterSpy();
  const spy = options.guard ?? guardSpy();
  const handle = createMapsHandler({
    googleKey: options.googleKey ?? "test-google-key",
    fetcher,
    meter,
    guard: spy.guard,
    clock: options.clock ?? (() => NOW),
    routeTokenSecret: "routeTokenSecret" in options
      ? options.routeTokenSecret
      : SECRET,
    timeoutMs: options.timeoutMs,
  });
  return { handle, calls, summary, reservations: spy.reservations };
}

Deno.test("v2 with a valid token: one Static Maps call drawing that route, no Directions", async () => {
  const h = v2Maps();
  const routeToken = await tokenFor();
  const { result: res, lines } = await captureConsole(() =>
    h.handle(post({ ...v2, routeToken }, { "x-bec-client": "2" }))
  );
  assert.equal(res.status, 200);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
  assert.equal(res.headers.get("Content-Type"), "image/png");
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls.filter((c) => isDirections(c.url)).length, 0);
  const tile = new URL(h.calls[0].url);
  assert.equal(tile.pathname, "/maps/api/staticmap");
  assert.equal(
    tile.searchParams.get("path"),
    `color:0xE8A33DFF|weight:3|enc:${POLYLINE}`,
  );
  assert.deepEqual(tile.searchParams.getAll("markers"), [
    "color:0xE8A33D|40.7516,-73.9834",
    "color:0xffffff|size:tiny|40.7484,-73.9857",
  ]);
  assert.equal(tile.searchParams.get("key"), "test-google-key");
  assert.equal(h.calls[0].init.redirect, "error");
  assert.deepEqual(h.reservations, ["static_maps route_preview"]);
  assert.deepEqual(h.summary(), [
    "static_maps route_preview v2 attempt",
    "static_maps route_preview v2 success",
  ]);
  assert.deepEqual(lines, []);
});

Deno.test("v2 without a token is a markers-only tile from one call", async () => {
  for (const input of [v2, { ...v2, routeToken: null }]) {
    const h = v2Maps();
    const res = await h.handle(post(input));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.equal(h.calls.length, 1);
    const tile = new URL(h.calls[0].url);
    assert.equal(tile.pathname, "/maps/api/staticmap");
    assert.equal(tile.searchParams.get("path"), null);
    assert.equal(tile.searchParams.getAll("markers").length, 2);
    assert.deepEqual(h.reservations, ["static_maps route_preview"]);
  }
});

Deno.test("v2 bad tokens and malformed bodies are 400 before any reservation or call", async () => {
  const good = await tokenFor();
  const [body, sig] = good.split(".");
  const tampered = `${body}.${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
  const otherDest = await tokenFor(POLYLINE, NOW, {
    ...ends,
    destLat: 40.7517,
  });
  const otherSecret = await tokenFor(POLYLINE, NOW, ends, SECRET + "-old");
  const cases: [unknown, string, Parameters<typeof v2Maps>[0]?][] = [
    // Tokens.
    [{ ...v2, routeToken: good }, "Invalid routeToken", {
      clock: () => NOW + 300_000,
    }],
    [{ ...v2, routeToken: tampered }, "Invalid routeToken"],
    [{ ...v2, routeToken: otherDest }, "Invalid routeToken"],
    [{ ...v2, destLat: 40.7517, routeToken: good }, "Invalid routeToken"],
    [{ ...v2, routeToken: otherSecret }, "Invalid routeToken"],
    [{ ...v2, routeToken: "" }, "Invalid routeToken"],
    [{ ...v2, routeToken: 42 }, "Invalid routeToken"],
    [{ ...v2, routeToken: { token: good } }, "Invalid routeToken"],
    [
      { ...v2, routeToken: good + "A".repeat(MAX_ROUTE_TOKEN_LENGTH) },
      "Invalid routeToken",
    ],
    // A server without the secret cannot vouch for any route.
    [{ ...v2, routeToken: good }, "Invalid routeToken", {
      routeTokenSecret: undefined,
    }],
    // Bodies.
    [{ ...v2, version: 1 }, "Unsupported version"],
    [{ ...v2, version: "2" }, "Unsupported version"],
    [{ ...v2, version: null, routeToken: good }, "Unsupported version"],
    [{ ...v2, colorHex: undefined }, MISSING_V2],
    [{ version: 2 }, MISSING_V2],
    [{ ...v2, originLat: "40.7484" }, "Invalid coordinates"],
    [{ ...v2, destLng: -181 }, "Invalid coordinates"],
    // Colors: exactly six hex digits, no "#", no three-digit shorthand.
    [{ ...v2, colorHex: "#E8A33D" }, "Invalid colorHex"],
    [{ ...v2, colorHex: "fff" }, "Invalid colorHex"],
    [{ ...v2, colorHex: "E8A33" }, "Invalid colorHex"],
    [{ ...v2, colorHex: "E8A33DFF" }, "Invalid colorHex"],
    [{ ...v2, colorHex: "red123" }, "Invalid colorHex"],
    [{ ...v2, colorHex: "E8A33D|path:enc" }, "Invalid colorHex"],
    [{ ...v2, colorHex: 0xe8a33d }, "Invalid colorHex"],
  ];
  for (const [input, error, options] of cases) {
    const h = v2Maps(options);
    const { result: res, lines } = await captureConsole(() =>
      h.handle(post(input))
    );
    assert.equal(res.status, 400, JSON.stringify(input).slice(0, 80));
    assert.deepEqual(await res.json(), { error, code: "invalid_request" });
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.reservations, []);
    assert.deepEqual(h.summary(), []);
    assert.deepEqual(lines, []);
  }
});

Deno.test("v2 drops an over-long route to markers before dispatch", async () => {
  // Each "?" is sent as %3F: 12,000 of them pass Google's 16,384-char URL.
  const long = v2Maps();
  await long.handle(
    post({ ...v2, routeToken: await tokenFor("?".repeat(12_000)) }),
  );
  assert.equal(long.calls.length, 1);
  assert(long.calls[0].url.length <= 16_384);
  assert.equal(new URL(long.calls[0].url).searchParams.get("path"), null);
  // A long route that fits is still drawn.
  const fits = v2Maps();
  await fits.handle(
    post({ ...v2, routeToken: await tokenFor("a".repeat(12_000)) }),
  );
  assert.equal(fits.calls.length, 1);
  assert(fits.calls[0].url.length <= 16_384);
  assert.equal(
    new URL(fits.calls[0].url).searchParams.get("path"),
    `color:0xE8A33DFF|weight:3|enc:${"a".repeat(12_000)}`,
  );
});

Deno.test("v2 previews switched off are 503 disabled; a cap is 429; no guard fails closed", async () => {
  const routeToken = await tokenFor();
  const off = v2Maps({ guard: guardSpy(DISABLED) });
  const res = await off.handle(post({ ...v2, routeToken }));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    error: "Internal server error",
    code: "disabled",
  });
  assert.equal(off.calls.length, 0);
  assert.deepEqual(off.reservations, ["static_maps route_preview"]);
  assert.deepEqual(off.summary(), [
    "static_maps route_preview legacy denied",
  ]);

  const capped = v2Maps({ guard: guardSpy(EXHAUSTED) });
  const limited = await capped.handle(post(v2));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "3600");
  assert.deepEqual(await limited.json(), {
    error: "Too many requests",
    code: "budget_exhausted",
  });
  assert.equal(capped.calls.length, 0);

  // Turning route_preview off leaves the legacy map (maps_legacy) alone.
  const previewsOff = guardSpy((_sku, operation) =>
    operation === "route_preview"
      ? DISABLED
      : { allowed: true, mode: "observe" }
  );
  const mixed = v2Maps({ guard: previewsOff });
  assert.equal((await mixed.handle(post(v2))).status, 503);
  assert.equal((await mixed.handle(post(body))).status, 200);
  assert.equal(mixed.calls.length, 2);

  const { fetcher, calls } = recorder(png);
  const unguarded = createMapsHandler({
    googleKey: "test-google-key",
    fetcher,
    routeTokenSecret: SECRET,
  });
  const closed = await unguarded(post(v2));
  assert.equal(closed.status, 503);
  assert.equal((await closed.json()).code, "guard_unavailable");
  assert.equal(calls.length, 0);

  const keyless = v2Maps({ googleKey: "" });
  assert.equal((await keyless.handle(post(v2))).status, 503);
  assert.equal(keyless.calls.length + keyless.reservations.length, 0);
});

Deno.test("v2 tile failures are 502 after one call, and nothing sensitive is logged", async () => {
  const routeToken = await tokenFor();
  const tiles: Respond[] = [
    () => new Response(SECRET_BODY, { status: 403 }),
    () =>
      new Response("<html>" + SECRET_BODY, {
        headers: { "Content-Type": "text/html" },
      }),
    () => new Response(SECRET_BODY),
    () => new Response(null, { headers: { "Content-Type": "image/png" } }),
    () => {
      throw new TypeError(
        "error sending request for url (https://maps.googleapis.com/maps/api/staticmap?key=AIzaSyFAKE-SECRET-0000)",
      );
    },
    hang,
  ];
  for (const tile of tiles) {
    const h = v2Maps({ tile, timeoutMs: 10 });
    const { result, lines } = await captureConsole(() =>
      h.handle(post({ ...v2, routeToken }))
    );
    assert.equal(result.status, 502);
    const text = await result.text();
    assert.deepEqual(JSON.parse(text), {
      error: "Internal server error",
      code: "upstream_failed",
    });
    assert.equal(h.calls.length, 1, "no automatic paid retries");
    for (
      const secret of [...SECRETS, routeToken, POLYLINE, SECRET, "40.7484"]
    ) {
      assert(!lines.join("\n").includes(secret), `logged ${secret}`);
      assert(!text.includes(secret));
    }
  }
});

Deno.test("v2 forwards only the image media type", async () => {
  const jpeg = v2Maps({
    tile: () =>
      new Response(PNG, {
        headers: { "Content-Type": "IMAGE/JPEG; charset=binary" },
      }),
  });
  const res = await jpeg.handle(post(v2));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "image/jpeg");
});

const MISSING_V2 =
  "Missing required fields: originLat, originLng, destLat, destLng, colorHex";
