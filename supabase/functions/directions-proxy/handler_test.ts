// deno test supabase/functions/directions-proxy/handler_test.ts
import assert from "node:assert/strict";
import {
  buildBlockDescription,
  createDirectionsHandler,
  type Step,
} from "./handler.ts";
import {
  captureConsole,
  DISABLED,
  EXHAUSTED,
  guardSpy,
  hang,
  METER_KEYS,
  meterSpy,
  post,
  recorder,
  SECRET_BODY,
  SECRETS,
} from "../_shared/testing.ts";
import { verifyRouteToken } from "../_shared/routeToken.ts";

const start = { lat: 40.7484, lng: -73.9857 };
const body = {
  originLat: 40.7484,
  originLng: -73.9857,
  destLat: 40.7516,
  destLng: -73.9834,
};

// Destination `meters` away from `from` on a compass bearing.
function along(from: { lat: number; lng: number }, bearing: number, m: number) {
  const r = Math.PI / 180;
  const d = m / 6371000;
  const b = bearing * r;
  const lat1 = from.lat * r;
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b),
  );
  const lng2 = from.lng * r + Math.atan2(
    Math.sin(b) * Math.sin(d) * Math.cos(lat1),
    Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
  );
  return { lat: lat2 / r, lng: lng2 / r };
}

const step = (bearing: number, meters: number, from = start): Step => ({
  start_location: from,
  end_location: along(from, bearing, meters),
  distance: { value: meters },
});

const route = (steps: Step[], seconds = 300) => ({
  status: "OK",
  routes: [{
    legs: [{ duration: { value: seconds }, steps }],
    overview_polyline: { points: "abc" },
  }],
});

function handler(
  respond: Parameters<typeof recorder>[0],
  options: { googleKey?: string; timeoutMs?: number } = {},
) {
  const { fetcher, calls } = recorder(respond);
  const { meter, events, summary } = meterSpy();
  const handle = createDirectionsHandler({
    googleKey: "test-google-key",
    fetcher,
    meter,
    ...options,
  });
  return { handle, calls, events, summary };
}

Deno.test("a step straight up an avenue reads as blocks uptown", () => {
  // Avenues run 29° east of true north. 400 m is five 80 m blocks.
  assert.equal(buildBlockDescription([step(29, 400)]), "five blocks uptown");
  assert.equal(buildBlockDescription([step(119, 548)]), "two avenues east");
  assert.equal(
    buildBlockDescription([step(209, 160), step(299, 274)]),
    "two blocks downtown\none avenue west",
  );
  assert.equal(buildBlockDescription([step(29, 2000)]), "25 blocks uptown");
  assert.equal(buildBlockDescription([step(29, 30)]), "right here");
  assert.equal(buildBlockDescription([]), "right here");
});

Deno.test("block description matches the deployed implementation", () => {
  let seed = 7;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  for (let i = 0; i < 2000; i++) {
    const steps = Array.from(
      { length: Math.floor(random() * 6) },
      () =>
        step(random() * 360, random() * 900, {
          lat: 40.7 + random() * 0.1,
          lng: -74 + random() * 0.1,
        }),
    );
    assert.equal(buildBlockDescription(steps), legacyBlockDescription(steps));
  }
});

Deno.test("legacy request returns the legacy body from one walking route", async () => {
  const { handle, calls } = handler(() =>
    Response.json(route([step(29, 400)], 299))
  );
  const res = await handle(post(body));
  assert.equal(res.status, 200);
  assert.equal(
    await res.text(),
    '{"durationMinutes":5,"blockDescription":"five blocks uptown"}',
  );
  assert.equal(res.headers.get("Content-Type"), "application/json");
  assert.match(
    res.headers.get("Access-Control-Allow-Headers") ?? "",
    /x-bec-client/,
  );
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(
    url.origin + url.pathname,
    "https://maps.googleapis.com/maps/api/directions/json",
  );
  assert.equal(url.searchParams.get("origin"), "40.7484,-73.9857");
  assert.equal(url.searchParams.get("destination"), "40.7516,-73.9834");
  assert.equal(url.searchParams.get("mode"), "walking");
  assert.equal(url.searchParams.get("key"), "test-google-key");
  assert.equal(calls[0].init.redirect, "error");
  assert(calls[0].init.signal instanceof AbortSignal);
});

Deno.test("short walks round up to one minute", async () => {
  const { handle } = handler(() => Response.json(route([], 10)));
  assert.deepEqual(await (await handle(post(body))).json(), {
    durationMinutes: 1,
    blockDescription: "right here",
  });
});

Deno.test("invalid input never reaches Google", async () => {
  const { handle, calls } = handler(() => Response.json(route([])));
  assert.equal(
    (await handle(new Request("https://t.invalid", { method: "OPTIONS" })))
      .status,
    200,
  );
  assert.equal((await handle(new Request("https://t.invalid"))).status, 405);
  const cases: [unknown, string][] = [
    [{}, "Missing required fields: originLat, originLng, destLat, destLng"],
    [
      { ...body, destLng: null },
      "Missing required fields: originLat, originLng, destLat, destLng",
    ],
    [
      "not json",
      "Missing required fields: originLat, originLng, destLat, destLng",
    ],
    [
      [1, 2, 3, 4],
      "Missing required fields: originLat, originLng, destLat, destLng",
    ],
    [
      { ...body, padding: "x".repeat(5000) },
      "Missing required fields: originLat, originLng, destLat, destLng",
    ],
    [{ ...body, originLat: "40.7" }, "Invalid coordinates"],
    [{ ...body, originLat: 91 }, "Invalid coordinates"],
    [{ ...body, destLng: -181 }, "Invalid coordinates"],
    [
      `{"originLat":1e999,"originLng":0,"destLat":0,"destLng":0}`,
      "Invalid coordinates",
    ],
  ];
  for (const [input, error] of cases) {
    const res = await handle(post(input));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error, code: "invalid_request" });
  }
  assert.equal(calls.length, 0);
});

Deno.test("missing Google key fails before dispatch", async () => {
  const { handle, calls } = handler(() => Response.json(route([])), {
    googleKey: "",
  });
  const res = await handle(post(body));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    error: "Internal server error",
    code: "disabled",
  });
  assert.equal(calls.length, 0);
});

Deno.test("no route is a 404, provider failures are 502 and never logged", async () => {
  const none = handler(() =>
    Response.json({ status: "ZERO_RESULTS", routes: [] })
  );
  const res = await none.handle(post(body));
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), {
    error: "No route found",
    code: "no_route",
  });

  const failures: Parameters<typeof recorder>[0][] = [
    () => new Response(SECRET_BODY, { status: 500 }),
    () =>
      Response.json({
        status: "REQUEST_DENIED",
        error_message: JSON.parse(SECRET_BODY).error.message,
      }),
    () => new Response("<html>" + SECRET_BODY),
    () => {
      throw new TypeError(
        "error sending request for url (https://maps.googleapis.com/?key=AIzaSyFAKE-SECRET-0000&origin=40.7128)",
      );
    },
    () => Response.json(route([{ bad: true } as unknown as Step])),
    hang,
  ];
  for (const respond of failures) {
    const { handle, calls } = handler(respond, { timeoutMs: 10 });
    const { result, lines } = await captureConsole(() => handle(post(body)));
    assert.equal(result.status, 502);
    const text = await result.text();
    assert.deepEqual(JSON.parse(text), {
      error: "Internal server error",
      code: "upstream_failed",
    });
    assert.equal(calls.length, 1, "no automatic paid retries");
    for (const secret of SECRETS) {
      assert(!lines.join("\n").includes(secret), `logged ${secret}`);
      assert(!text.includes(secret));
    }
  }
});

Deno.test("burst filter answers 429 with a code and Retry-After", async () => {
  const { handle, calls } = handler(() => Response.json(route([])));
  const ip = crypto.randomUUID();
  for (let i = 0; i < 20; i++) await handle(post(body, {}, ip));
  const res = await handle(post(body, {}, ip));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "60");
  assert.deepEqual(await res.json(), {
    error: "Too many requests",
    code: "rate_limited",
  });
  assert.equal(calls.length, 20);
});

// Verbatim copy of the function deployed before the handler was extracted.
// deno-fmt-ignore
function legacyBlockDescription(steps: Array<{
  start_location: { lat: number; lng: number };
  end_location: { lat: number; lng: number };
  distance: { value: number };
}>): string {
  const MANHATTAN_GRID_OFFSET = 29;
  function computeBearing(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const lat1R = lat1 * Math.PI / 180;
    const lat2R = lat2 * Math.PI / 180;
    const y = Math.sin(dLng) * Math.cos(lat2R);
    const x = Math.cos(lat1R) * Math.sin(lat2R) - Math.sin(lat1R) * Math.cos(lat2R) * Math.cos(dLng);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  let nsMeters = 0; // positive = uptown
  let ewMeters = 0; // positive = east

  for (const step of steps) {
    const bearing = computeBearing(
      step.start_location.lat, step.start_location.lng,
      step.end_location.lat, step.end_location.lng,
    );
    // Rotate so 0° aligns with "uptown" along Manhattan avenues
    const gridRad = ((bearing - MANHATTAN_GRID_OFFSET + 360) % 360) * Math.PI / 180;
    const dist = step.distance.value;
    nsMeters += Math.cos(gridRad) * dist;
    ewMeters += Math.sin(gridRad) * dist;
  }

  const nsBlocks = Math.round(Math.abs(nsMeters) / 80);
  const ewAvenues = Math.round(Math.abs(ewMeters) / 274);
  const nsDir = nsMeters >= 0 ? "uptown" : "downtown";
  const ewDir = ewMeters >= 0 ? "east" : "west";

  const words = [
    "zero", "one", "two", "three", "four", "five", "six", "seven",
    "eight", "nine", "ten", "eleven", "twelve", "thirteen",
    "fourteen", "fifteen", "sixteen", "seventeen", "eighteen",
    "nineteen", "twenty",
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

Deno.test("meters one Directions attempt and its outcome per request", async () => {
  const ok = handler(() => Response.json(route([step(29, 400)])));
  await ok.handle(post(body));
  await ok.handle(post(body, { "x-bec-client": "2" }));
  await ok.handle(post({ ...body, originLat: 99 }));
  assert.deepEqual(ok.summary(), [
    "directions directions_legacy legacy attempt",
    "directions directions_legacy legacy success",
    "directions directions_legacy v2 attempt",
    "directions directions_legacy v2 success",
  ]);
  assert.equal(ok.events[1].status_class, "2xx");
  const none = handler(() => Response.json({ status: "ZERO_RESULTS" }));
  await none.handle(post(body));
  assert.deepEqual(none.summary().slice(1), [
    "directions directions_legacy legacy empty",
  ]);
  const slow = handler(hang, { timeoutMs: 10 });
  await slow.handle(post(body));
  assert.deepEqual(slow.events[1], {
    sku: "directions",
    operation: "directions_legacy",
    client: "legacy",
    outcome: "failure",
    status_class: "timeout",
    latency: "lt250",
  });
  for (const e of [...ok.events, ...none.events, ...slow.events]) {
    assert.deepEqual(Object.keys(e).sort(), METER_KEYS);
    assert(!JSON.stringify(e).match(/\d{2}\.\d/), "no coordinates");
  }
});

// ----- v2: one walking route plus a signed route token -----

const SECRET = "test-route-secret-0123456789abcdef0123456789";
const NOW = Date.UTC(2026, 11, 13, 17, 0, 0);
const POLYLINE = "a~l~Fjk~uOw|@SECRETPOLYLINE";
const v2 = { version: 2, ...body };
const v2Route = (points: unknown = POLYLINE): {
  status: string;
  routes: { overview_polyline?: unknown; [key: string]: unknown }[];
} => ({
  status: "OK",
  routes: [{
    legs: [{ duration: { value: 299 }, steps: [step(29, 400)] }],
    overview_polyline: { points },
    warnings: [
      "Walking directions are in beta. Use caution.",
      "",
      7,
    ],
    copyrights: "Map data ©2026 Google",
  }],
});

function v2Handler(
  respond: Parameters<typeof recorder>[0] = () => Response.json(v2Route()),
  options: {
    routeTokenSecret?: string;
    guard?: ReturnType<typeof guardSpy>;
    timeoutMs?: number;
  } = {},
) {
  const { fetcher, calls } = recorder(respond);
  const { meter, summary } = meterSpy();
  const spy = options.guard ?? guardSpy();
  const handle = createDirectionsHandler({
    googleKey: "test-google-key",
    fetcher,
    meter,
    guard: spy.guard,
    clock: () => NOW,
    routeTokenSecret: "routeTokenSecret" in options
      ? options.routeTokenSecret
      : SECRET,
    timeoutMs: options.timeoutMs,
  });
  return { handle, calls, summary, reservations: spy.reservations };
}

Deno.test("v2: one walking route with warnings, copyrights and a verifiable token", async () => {
  const h = v2Handler();
  const { result: res, lines } = await captureConsole(() =>
    h.handle(post(v2, { "x-bec-client": "2" }))
  );
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.deepEqual(Object.keys(json), [
    "version",
    "durationMinutes",
    "blockDescription",
    "warnings",
    "copyrights",
    "routeToken",
  ]);
  assert.equal(json.version, 2);
  assert.equal(json.durationMinutes, 5);
  assert.equal(json.blockDescription, "five blocks uptown");
  assert.deepEqual(json.warnings, [
    "Walking directions are in beta. Use caution.",
  ]);
  assert.equal(json.copyrights, "Map data ©2026 Google");
  assert.equal(typeof json.routeToken, "string");
  assert(!json.routeToken.includes("test-google-key"));
  assert(
    !atob(json.routeToken.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))
      .includes("test-google-key"),
  );

  // Exactly one Directions call, guarded as walk_route.
  assert.equal(h.calls.length, 1);
  const url = new URL(h.calls[0].url);
  assert.equal(url.pathname, "/maps/api/directions/json");
  assert.equal(url.searchParams.get("mode"), "walking");
  assert.equal(url.searchParams.get("origin"), "40.7484,-73.9857");
  assert.equal(url.searchParams.get("destination"), "40.7516,-73.9834");
  assert.deepEqual(h.reservations, ["directions walk_route"]);
  assert.deepEqual(h.summary(), [
    "directions walk_route v2 attempt",
    "directions walk_route v2 success",
  ]);

  // The token verifies for these endpoints until it expires.
  assert.equal(
    await verifyRouteToken(SECRET, json.routeToken, body, NOW),
    POLYLINE,
  );
  assert.equal(
    await verifyRouteToken(SECRET, json.routeToken, body, NOW + 299_000),
    POLYLINE,
  );
  assert.equal(
    await verifyRouteToken(SECRET, json.routeToken, body, NOW + 300_000),
    null,
  );
  assert.equal(
    await verifyRouteToken(SECRET + "x", json.routeToken, body, NOW),
    null,
  );
  assert.equal(
    await verifyRouteToken(
      SECRET,
      json.routeToken,
      { ...body, destLat: 40.7517 },
      NOW,
    ),
    null,
  );
  assert.deepEqual(lines, []);
});

Deno.test("v2 legacy fields keep the legacy minutes and blocks", async () => {
  const legacy = await (await handler(() => Response.json(v2Route())).handle(
    post(body),
  )).json();
  const next = await (await v2Handler().handle(post(v2))).json();
  assert.deepEqual(legacy, {
    durationMinutes: next.durationMinutes,
    blockDescription: next.blockDescription,
  });
});

Deno.test("v2 without a usable secret or polyline returns the route without a token", async () => {
  const cases: [string | undefined, unknown][] = [
    [undefined, POLYLINE],
    ["", POLYLINE],
    ["too-short-secret", POLYLINE],
    [SECRET, "missing"],
    [SECRET, null],
    [SECRET, ""],
    [SECRET, "not a polyline\n"],
    [SECRET, "?".repeat(13_000)], // the token would pass 16 KiB
  ];
  for (const [routeTokenSecret, points] of cases) {
    const route = v2Route(points);
    if (points === "missing") delete route.routes[0].overview_polyline;
    const h = v2Handler(() => Response.json(route), { routeTokenSecret });
    const res = await h.handle(post(v2));
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.version, 2);
    assert.equal(json.durationMinutes, 5);
    assert.equal("routeToken" in json, false);
    assert.equal(h.calls.length, 1);
  }
  // Just under the limit still signs.
  const big = v2Handler(() => Response.json(v2Route("?".repeat(12_000))));
  const { routeToken } = await (await big.handle(post(v2))).json();
  assert(routeToken.length <= 16 * 1024);
  assert.equal(
    await verifyRouteToken(SECRET, routeToken, body, NOW),
    "?".repeat(12_000),
  );
});

Deno.test("malformed v2 is a 400 and never falls back to v1", async () => {
  const h = v2Handler();
  const cases: [unknown, string][] = [
    [{ ...v2, version: 1 }, "Unsupported version"],
    [{ ...v2, version: "2" }, "Unsupported version"],
    [{ ...v2, version: null }, "Unsupported version"],
    [{ ...body, version: 3 }, "Unsupported version"],
    [{ version: 2 }, MISSING_V2],
    [{ ...v2, destLng: null }, MISSING_V2],
    [{ ...v2, originLat: "40.7484" }, "Invalid coordinates"],
    [{ ...v2, originLat: 90.5 }, "Invalid coordinates"],
    [{ ...v2, destLng: 180.01 }, "Invalid coordinates"],
    [
      `{"version":2,"originLat":1e999,"originLng":0,"destLat":0,"destLng":0}`,
      "Invalid coordinates",
    ],
  ];
  for (const [input, error] of cases) {
    const res = await h.handle(post(input));
    assert.equal(res.status, 400, JSON.stringify(input));
    assert.deepEqual(await res.json(), { error, code: "invalid_request" });
  }
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.reservations, []);
  assert.deepEqual(h.summary(), []);
});

Deno.test("v2 denials: off is 503 disabled, a cap is 429, a missing guard fails closed", async () => {
  const off = v2Handler(undefined, { guard: guardSpy(DISABLED) });
  const res = await off.handle(post(v2));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    error: "Internal server error",
    code: "disabled",
  });
  assert.equal(off.calls.length, 0);

  const capped = v2Handler(undefined, { guard: guardSpy(EXHAUSTED) });
  const limited = await capped.handle(post(v2));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "3600");
  assert.deepEqual(await limited.json(), {
    error: "Too many requests",
    code: "budget_exhausted",
  });
  assert.equal(capped.calls.length, 0);

  // No guard configured: legacy routes still run, walk_route does not.
  const { fetcher, calls } = recorder(() => Response.json(v2Route()));
  const unguarded = createDirectionsHandler({
    googleKey: "test-google-key",
    fetcher,
    routeTokenSecret: SECRET,
  });
  const closed = await unguarded(post(v2));
  assert.equal(closed.status, 503);
  assert.equal((await closed.json()).code, "guard_unavailable");
  assert.equal(calls.length, 0);
  assert.equal((await unguarded(post(body))).status, 200);
  assert.equal(calls.length, 1);
});

Deno.test("v2: no route is 404, failures are 502 and nothing sensitive is logged", async () => {
  const none = v2Handler(() =>
    Response.json({ status: "ZERO_RESULTS", routes: [] })
  );
  const res = await none.handle(post(v2));
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), {
    error: "No route found",
    code: "no_route",
  });
  assert.deepEqual(none.summary(), [
    "directions walk_route legacy attempt",
    "directions walk_route legacy empty",
  ]);

  const failures: Parameters<typeof recorder>[0][] = [
    () => new Response(SECRET_BODY, { status: 500 }),
    () =>
      Response.json({
        status: "OVER_QUERY_LIMIT",
        error_message: JSON.parse(SECRET_BODY).error.message,
      }),
    () => {
      throw new TypeError(
        "error sending request for url (https://maps.googleapis.com/?key=AIzaSyFAKE-SECRET-0000&origin=40.7128)",
      );
    },
    hang,
  ];
  for (const respond of failures) {
    const h = v2Handler(respond, { timeoutMs: 10 });
    const { result, lines } = await captureConsole(() => h.handle(post(v2)));
    assert.equal(result.status, 502);
    const text = await result.text();
    assert.deepEqual(JSON.parse(text), {
      error: "Internal server error",
      code: "upstream_failed",
    });
    assert.equal(h.calls.length, 1, "no automatic paid retries");
    for (const secret of [...SECRETS, SECRET, "40.7484", "-73.98"]) {
      assert(!lines.join("\n").includes(secret), `logged ${secret}`);
      assert(!text.includes(secret));
    }
  }
});

const MISSING_V2 =
  "Missing required fields: originLat, originLng, destLat, destLng";
