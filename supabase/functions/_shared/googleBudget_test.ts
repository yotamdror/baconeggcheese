// deno test supabase/functions/_shared/googleBudget_test.ts
// Guard policy and how every handler applies it, with fake reservations and
// a fake Google. The database side is in supabase/tests/google_budget.sql
// and googleBudget_db_test.ts.
import assert from "node:assert/strict";
import {
  createGuard,
  GoogleDenied,
  parseReservation,
  type Reservation,
  type Reserve,
  unguarded,
} from "./googleBudget.ts";
import type { Operation, Sku } from "./googleMeter.ts";
import {
  captureConsole,
  hang,
  isGoogle,
  meterSpy,
  post,
  recorder,
} from "./testing.ts";
import { createPlacesHandler } from "../places-proxy/handler.ts";
import { createDirectionsHandler } from "../directions-proxy/handler.ts";
import { createMapsHandler } from "../maps-proxy/handler.ts";
import { createGeocodeHandler } from "../geocode-proxy/handler.ts";

const OBSERVE: Reservation = { allowed: true, mode: "observe" };
const ENFORCE: Reservation = { allowed: true, mode: "enforce" };
const EXHAUSTED: Reservation = {
  allowed: false,
  code: "budget_exhausted",
  retryAfter: 3600,
};
const DISABLED: Reservation = {
  allowed: false,
  code: "disabled",
  retryAfter: null,
};
const MISSING: Reservation = {
  allowed: false,
  code: "not_configured",
  retryAfter: null,
};

type Answer = Reservation | Error | ((sku: Sku) => Reservation | Error);

// Fake google_reserve. `timeline` interleaves reservations with fetches.
function budget(answer: Answer, timeline: string[] = []) {
  const reservations: string[] = [];
  const reserve: Reserve = (sku, operation) => {
    reservations.push(`${sku} ${operation}`);
    timeline.push(`reserve ${sku}`);
    const a = typeof answer === "function" ? answer(sku) : answer;
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
  };
  return { reserve, reservations, timeline };
}

async function denial(promise: Promise<void>) {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof GoogleDenied);
    return [error.status, error.code, error.retryAfter];
  }
  return "allowed";
}

Deno.test("reservation answers are parsed strictly", () => {
  assert.deepEqual(
    parseReservation({ allowed: true, code: "ok", mode: "enforce" }),
    ENFORCE,
  );
  assert.deepEqual(
    parseReservation({
      allowed: false,
      code: "budget_exhausted",
      retry_after: 59.2,
    }),
    { allowed: false, code: "budget_exhausted", retryAfter: 60 },
  );
  assert.deepEqual(
    parseReservation({ allowed: false, code: "disabled", retry_after: null }),
    DISABLED,
  );
  for (
    const bad of [
      null,
      "ok",
      {},
      { allowed: "true", mode: "observe" },
      { allowed: true },
      { allowed: true, mode: "unlimited" },
      { allowed: false, code: "maybe" },
    ]
  ) {
    assert.throws(() => parseReservation(bad));
  }
});

Deno.test("guard maps answers to 429/503 and fails open only for legacy observe paths", async () => {
  const guard = (answer: Answer, failClosed = false) =>
    createGuard({ reserve: budget(answer).reserve, failClosed });
  const down = new Error("db down");
  assert.equal(
    await denial(guard(OBSERVE)("directions", "maps_legacy")),
    "allowed",
  );
  assert.deepEqual(
    await denial(guard(EXHAUSTED)("directions", "maps_legacy")),
    [
      429,
      "budget_exhausted",
      3600,
    ],
  );
  assert.deepEqual(await denial(guard(DISABLED)("directions", "maps_legacy")), [
    503,
    "disabled",
    60,
  ]);
  assert.deepEqual(await denial(guard(MISSING)("directions", "maps_legacy")), [
    503,
    "guard_unavailable",
    60,
  ]);

  // Unreachable guard: legacy observe paths keep working, with a fixed log.
  const { result, lines } = await captureConsole(() =>
    denial(guard(down)("places_text_enterprise", "food_search"))
  );
  assert.equal(result, "allowed");
  assert.deepEqual(lines, [
    "Google budget guard unavailable; legacy call allowed",
  ]);
  for (const op of ["spot_find", "route_preview"] as Operation[]) {
    assert.deepEqual(await denial(guard(down)("places_text_pro", op)), [
      503,
      "guard_unavailable",
      60,
    ]);
  }
  assert.deepEqual(await denial(guard(down, true)("directions", "geocode")), [
    503,
    "guard_unavailable",
    60,
  ]);
  assert.deepEqual(
    await denial(createGuard({})("directions", "spot_details")),
    [503, "guard_unavailable", 60],
  );

  // A SKU last seen enforced (or denied) fails closed when the guard breaks.
  let answer: Reservation | Error = ENFORCE;
  const flaky = createGuard({ reserve: budget(() => answer).reserve });
  await flaky("static_maps", "maps_legacy");
  answer = down;
  assert.deepEqual(await denial(flaky("static_maps", "maps_legacy")), [
    503,
    "guard_unavailable",
    60,
  ]);
  await captureConsole(async () => {
    assert.equal(await denial(flaky("directions", "maps_legacy")), "allowed");
  });
  answer = OBSERVE;
  await flaky("static_maps", "maps_legacy");
  answer = down;
  await captureConsole(async () => {
    assert.equal(await denial(flaky("static_maps", "maps_legacy")), "allowed");
  });
  answer = DISABLED;
  await denial(flaky("places_text_pro", "geocode"));
  answer = down;
  assert.deepEqual(await denial(flaky("places_text_pro", "geocode")), [
    503,
    "guard_unavailable",
    60,
  ]);

  assert.equal(
    await denial(unguarded("directions", "directions_legacy")),
    "allowed",
  );
  assert.deepEqual(await denial(unguarded("places_text_pro", "spot_find")), [
    503,
    "guard_unavailable",
    60,
  ]);
});

// ----- Handlers -----

const center = { latitude: 40.75, longitude: -73.98 };
const nearby = {
  id: "1",
  displayName: { text: "Corner shop" },
  location: center,
  currentOpeningHours: { openNow: true },
};
const route = {
  status: "OK",
  routes: [{
    legs: [{ duration: { value: 300 }, steps: [] }],
    overview_polyline: { points: "abc" },
  }],
};
const endpoints = {
  originLat: 40.7484,
  originLng: -73.9857,
  destLat: 40.7516,
  destLng: -73.9834,
};

// A fake Google that answers by endpoint and logs fetches on the timeline.
function google(
  timeline: string[] = [],
  respond?: Parameters<typeof recorder>[0],
) {
  return recorder((url, init) => {
    const path = new URL(url).pathname;
    const sku = path.includes("staticmap")
      ? "static_maps"
      : path.includes("directions")
      ? "directions"
      : "places";
    timeline.push(`fetch ${sku}`);
    if (respond) return respond(url, init);
    if (sku === "static_maps") return new Response(new Uint8Array([1]));
    if (sku === "directions") return Response.json(route);
    return Response.json({ places: [nearby] });
  });
}

function handlers(
  answer: Answer,
  options: { timeoutMs?: number; respond?: Parameters<typeof recorder>[0] } =
    {},
) {
  const timeline: string[] = [];
  const { reserve, reservations } = budget(answer, timeline);
  const { fetcher, calls } = google(timeline, options.respond);
  const { meter, summary } = meterSpy();
  const deps = {
    googleKey: "test-google-key",
    fetcher,
    meter,
    guard: createGuard({ reserve }),
    timeoutMs: options.timeoutMs,
  };
  return {
    places: createPlacesHandler({
      ...deps,
      supabaseUrl: "",
      usageKey: "",
      lookupFood: (key) => Promise.resolve({ key, search: key }),
    }),
    directions: createDirectionsHandler(deps),
    maps: createMapsHandler(deps),
    geocode: createGeocodeHandler(deps),
    calls,
    reservations,
    timeline,
    summary,
  };
}

Deno.test("a cap denial is 429 with Retry-After, never an empty or closed answer", async () => {
  const h = handlers(EXHAUSTED);
  const responses = [
    await h.places(post({ category: "bec", ...center })),
    await h.directions(post(endpoints)),
    await h.maps(post({ ...endpoints, colorHex: "#fff" })),
    await h.geocode(post({ query: "union square" })),
  ];
  for (const res of responses) {
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("Retry-After"), "3600");
    assert.deepEqual(await res.json(), {
      error: "Too many requests",
      code: "budget_exhausted",
    });
  }
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.summary(), [
    "places_text_enterprise food_search legacy denied",
    "directions directions_legacy legacy denied",
    "directions maps_legacy legacy denied",
    "static_maps maps_legacy legacy denied",
    "places_text_pro geocode legacy denied",
  ]);
});

Deno.test("a switched-off or broken guard is 503 with the legacy error string", async () => {
  for (
    const [answer, code] of [[DISABLED, "disabled"], [
      MISSING,
      "guard_unavailable",
    ]] as const
  ) {
    const h = handlers(answer);
    const expected = [
      [
        await h.places(post({ category: "pizza", ...center })),
        "Place search unavailable",
      ],
      [await h.directions(post(endpoints)), "Internal server error"],
      [
        await h.maps(post({ ...endpoints, colorHex: "#fff" })),
        "Internal server error",
      ],
      [await h.geocode(post({ query: "soho" })), "Internal server error"],
    ] as const;
    for (const [res, error] of expected) {
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("Retry-After"), null);
      assert.deepEqual(await res.json(), { error, code });
    }
    assert.equal(h.calls.length, 0);
  }
});

Deno.test("legacy maps reserves immediately before each of its two fetches", async () => {
  const h = handlers(OBSERVE);
  assert.equal(
    (await h.maps(post({ ...endpoints, colorHex: "#fff" }))).status,
    200,
  );
  assert.deepEqual(h.timeline, [
    "reserve directions",
    "fetch directions",
    "reserve static_maps",
    "fetch static_maps",
  ]);
  assert.deepEqual(h.reservations, [
    "directions maps_legacy",
    "static_maps maps_legacy",
  ]);
});

Deno.test("legacy maps: a denied route still gets a marker-only tile; a denied tile is 429", async () => {
  const routeDenied = handlers((sku) =>
    sku === "directions" ? EXHAUSTED : OBSERVE
  );
  const res = await routeDenied.maps(post({ ...endpoints, colorHex: "#fff" }));
  assert.equal(res.status, 200);
  assert.deepEqual(routeDenied.timeline, [
    "reserve directions",
    "reserve static_maps",
    "fetch static_maps",
  ]);
  assert.equal(
    new URL(routeDenied.calls[0].url).searchParams.get("path"),
    null,
  );

  const tileDenied = handlers((sku) =>
    sku === "static_maps" ? EXHAUSTED : OBSERVE
  );
  const denied = await tileDenied.maps(
    post({ ...endpoints, colorHex: "#fff" }),
  );
  assert.equal(denied.status, 429);
  assert.equal(tileDenied.calls.filter(isGoogle).length, 1); // The route was spent.
  assert.deepEqual(tileDenied.summary(), [
    "directions maps_legacy legacy attempt",
    "directions maps_legacy legacy success",
    "static_maps maps_legacy legacy denied",
  ]);
});

Deno.test("a timeout keeps its reservation and is not retried", async () => {
  const h = handlers(OBSERVE, { timeoutMs: 10, respond: hang });
  const res = await h.places(post({ category: "bagel", ...center }));
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), {
    error: "Place search unavailable",
    code: "upstream_failed",
  });
  assert.deepEqual(h.timeline, [
    "reserve places_text_enterprise",
    "fetch places",
  ]);
  assert.deepEqual(h.summary(), [
    "places_text_enterprise food_search legacy attempt",
    "places_text_enterprise food_search legacy failure",
  ]);
});

Deno.test("a double tap is two reservations and two dispatches", async () => {
  const h = handlers(OBSERVE);
  const ip = crypto.randomUUID();
  await Promise.all([
    h.directions(post(endpoints, {}, ip)),
    h.directions(post(endpoints, {}, ip)),
  ]);
  assert.equal(h.reservations.length, 2);
  assert.equal(h.calls.length, 2);
});

Deno.test("reservations, Google dispatches and meter attempts reconcile per SKU", async () => {
  const h = handlers(OBSERVE);
  const script = [
    () => h.places(post({ category: "bec", ...center })),
    () =>
      h.places(post({ category: "pizza", ...center }, { "x-bec-client": "2" })),
    () => h.places(post({ category: "chopped-cheese", ...center })),
    () => h.places(post({ category: "BAD", ...center })),
    () => h.directions(post(endpoints)),
    () => h.maps(post({ ...endpoints, colorHex: "#abc" })),
    () => h.geocode(post({ query: "times square" })),
    () => h.geocode(post({ query: "   " })),
  ];
  for (const step of script) await step();
  const count = (list: string[]) =>
    list.reduce<Record<string, number>>((acc, sku) => {
      acc[sku] = (acc[sku] ?? 0) + 1;
      return acc;
    }, {});
  const reserved = count(h.reservations.map((r) => r.split(" ")[0]));
  const attempts = count(
    h.summary().filter((s) => s.endsWith(" attempt")).map((s) =>
      s.split(" ")[0]
    ),
  );
  assert.deepEqual(reserved, {
    places_text_enterprise: 2,
    places_nearby_enterprise: 1,
    directions: 2,
    static_maps: 1,
    places_text_pro: 1,
  });
  assert.deepEqual(attempts, reserved);
  assert.equal(h.calls.length, 7);
});
