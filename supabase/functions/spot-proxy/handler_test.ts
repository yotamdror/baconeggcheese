// deno test supabase/functions/spot-proxy/handler_test.ts
import assert from "node:assert/strict";
import { createSpotHandler } from "./handler.ts";
import {
  captureConsole,
  DISABLED,
  EXHAUSTED,
  guardSpy,
  hang,
  meterSpy,
  OBSERVE,
  post,
  recorder,
  SECRET_BODY,
  SECRETS,
} from "../_shared/testing.ts";
import { placesSku } from "../_shared/googleMeter.ts";

// Wednesday 16 December 2026, 10:00 in New York.
const NOW = Date.UTC(2026, 11, 16, 15, 0);
const origin = { latitude: 40.7359, longitude: -73.9911 };
const ID = "ChIJ-Spot_0123";
const NEW_ID = "ChIJ-Spot_4567";

const candidate = (n: number) => ({
  id: `ChIJ-candidate-${n}`,
  displayName: { text: `Joe's Pizza ${n}` },
  formattedAddress: `${n} Carmine St, New York, NY 10014, USA`,
  location: { latitude: 40.7 + n, longitude: -74.0 },
  attributions: [{ provider: "Example", providerUri: "https://e.example" }],
});

// Wednesday 7am to 10pm.
const periods = [{
  open: { day: 3, hour: 7, minute: 0 },
  close: { day: 3, hour: 22, minute: 0 },
}];
const place = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  displayName: { text: "Joe's Pizza", languageCode: "en" },
  formattedAddress: "7 Carmine St, New York, NY 10014, USA",
  location: { latitude: 40.7305, longitude: -74.0021 },
  currentOpeningHours: { openNow: true, periods, weekdayDescriptions: [] },
  regularOpeningHours: { openNow: true, periods },
  attributions: [{ provider: "Example", providerUri: "https://e.example" }],
  ...overrides,
});

const googleError = (status: number, code: string) =>
  Response.json({
    error: {
      code: status,
      message: JSON.parse(SECRET_BODY).error.message,
      status: code,
    },
  }, { status });

function handler(
  respond: Parameters<typeof recorder>[0],
  options: {
    guard?: ReturnType<typeof guardSpy>;
    googleKey?: string;
    timeoutMs?: number;
  } = {},
) {
  const { fetcher, calls } = recorder(respond);
  const { meter, summary } = meterSpy();
  const spy = options.guard ?? guardSpy();
  const handle = createSpotHandler({
    googleKey: options.googleKey ?? "test-google-key",
    fetcher,
    meter,
    guard: spy.guard,
    clock: () => NOW,
    timeoutMs: options.timeoutMs,
  });
  return { handle, calls, summary, reservations: spy.reservations };
}

const find = (query: unknown, at: unknown = origin) =>
  post({ action: "find", query, ...(at as object) }, { "x-bec-client": "2" });
const details = (placeId: unknown, extra: Record<string, unknown> = {}) =>
  post({ action: "details", placeId, ...extra }, { "x-bec-client": "2" });

// ----- find -----

Deno.test("find: one Text Search Pro with the exact mask, at most five results in provider order", async () => {
  const h = handler(() =>
    Response.json({
      places: [
        candidate(1),
        { ...candidate(2), id: "bad id/../x" },
        { ...candidate(3), location: { latitude: 91, longitude: 0 } },
        { ...candidate(4), location: { latitude: "40.7", longitude: -74 } },
        { ...candidate(5), id: undefined },
        candidate(6),
        { ...candidate(7), displayName: undefined, formattedAddress: 7 },
        candidate(8),
        candidate(9),
        candidate(10),
      ],
    })
  );
  const { result: res, lines } = await captureConsole(() =>
    h.handle(find("  Joe's \n\t Pizza  "))
  );
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.deepEqual(results.map((r: { placeId: string }) => r.placeId), [
    "ChIJ-candidate-1",
    "ChIJ-candidate-6",
    "ChIJ-candidate-7",
    "ChIJ-candidate-8",
    "ChIJ-candidate-9",
  ]);
  assert.deepEqual(results[0], {
    placeId: "ChIJ-candidate-1",
    name: "Joe's Pizza 1",
    address: "1 Carmine St, New York, NY 10014, USA",
    latitude: 41.7,
    longitude: -74.0,
    attributions: [{ provider: "Example", providerUri: "https://e.example" }],
  });
  assert.equal(results[2].name, "");
  assert.equal(results[2].address, "");

  assert.equal(h.calls.length, 1);
  const [call] = h.calls;
  assert.equal(call.url, "https://places.googleapis.com/v1/places:searchText");
  assert.equal(call.init.method, "POST");
  assert.equal(call.headers.get("X-Goog-Api-Key"), "test-google-key");
  assert.equal(
    call.headers.get("X-Goog-FieldMask"),
    "places.id,places.displayName,places.formattedAddress,places.location," +
      "places.attributions",
  );
  assert.deepEqual(call.body, {
    textQuery: "Joe's Pizza",
    locationBias: { circle: { center: origin, radius: 2000 } },
    pageSize: 5,
    languageCode: "en",
  });
  assert.equal(call.init.redirect, "error");
  assert(call.init.signal instanceof AbortSignal);
  assert.equal(
    placesSku("searchText", call.headers.get("X-Goog-FieldMask")!),
    "places_text_pro",
  );
  assert.deepEqual(h.reservations, ["places_text_pro spot_find"]);
  assert.deepEqual(h.summary(), [
    "places_text_pro spot_find v2 attempt",
    "places_text_pro spot_find v2 success",
  ]);
  assert.deepEqual(lines, []);
});

Deno.test("find: no match is an empty list, metered as empty", async () => {
  const h = handler(() => Response.json({}));
  const res = await h.handle(find("zzzz qqqq"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { results: [] });
  assert.deepEqual(h.summary().slice(1), [
    "places_text_pro spot_find v2 empty",
  ]);
});

Deno.test("find: queries are 2-120 characters after trimming; bad input costs nothing", async () => {
  const h = handler(() => Response.json({ places: [candidate(1)] }));
  for (
    const query of [
      undefined,
      5,
      ["pizza"],
      "",
      "   ",
      "a",
      "  a  ",
      "x".repeat(121),
      ` ${"x".repeat(60)}  ${"y".repeat(60)} `, // 121 once collapsed
      "ab\u0000cd",
      "ab\u007fcd",
    ]
  ) {
    const res = await h.handle(find(query));
    assert.equal(res.status, 400, JSON.stringify(query));
    assert.deepEqual(await res.json(), {
      error: "Invalid query",
      code: "invalid_request",
    });
  }
  for (
    const at of [
      {},
      { latitude: 40.7 },
      { latitude: "40.7", longitude: -74 },
      { latitude: 91, longitude: -74 },
      { latitude: 40.7, longitude: -181 },
      { latitude: null, longitude: null },
    ]
  ) {
    const res = await h.handle(find("pizza", at));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: "Invalid coordinates",
      code: "invalid_request",
    });
  }
  for (
    const input of [{}, { action: "search", query: "pizza", ...origin }, "nope"]
  ) {
    const res = await h.handle(post(input));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "invalid_request");
  }
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.reservations, []);
  assert.deepEqual(h.summary(), []);

  // Both limits are inclusive; whitespace and emoji count once each.
  await h.handle(find(" a  b "));
  await h.handle(find("🍕".repeat(120)));
  assert.equal(h.calls.length, 2);
  assert.equal((h.calls[0].body as { textQuery: string }).textQuery, "a b");
});

// ----- details -----

Deno.test("details: one Place Details Enterprise call with the exact mask, decodable as Place", async () => {
  const h = handler(() => Response.json(place()));
  const { result: res, lines } = await captureConsole(() =>
    h.handle(details(ID))
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    place: {
      id: ID,
      displayName: { text: "Joe's Pizza" },
      formattedAddress: "7 Carmine St, New York, NY 10014, USA",
      location: { latitude: 40.7305, longitude: -74.0021 },
      currentOpeningHours: { openNow: true },
      regularOpeningHours: { openNow: true },
      hoursLabel: "closes 10pm",
      attributions: [{ provider: "Example", providerUri: "https://e.example" }],
      hoursKnown: true,
      reviews: [],
      highlightedReview: null,
    },
  });
  assert.equal(h.calls.length, 1);
  const [call] = h.calls;
  const url = new URL(call.url);
  assert.equal(url.origin, "https://places.googleapis.com");
  assert.equal(url.pathname, `/v1/places/${ID}`);
  assert.equal(url.searchParams.get("languageCode"), "en");
  assert.equal(call.init.method, "GET");
  assert.equal(call.init.body, undefined);
  assert.equal(call.headers.get("X-Goog-Api-Key"), "test-google-key");
  assert.equal(
    call.headers.get("X-Goog-FieldMask"),
    "id,displayName,formattedAddress,location,currentOpeningHours," +
      "regularOpeningHours,attributions",
  );
  // Hours put this mask in the Enterprise tier, and no higher.
  assert.equal(
    placesSku("searchText", call.headers.get("X-Goog-FieldMask")!),
    "places_text_enterprise",
  );
  assert.equal(call.init.redirect, "error");
  assert.deepEqual(h.reservations, ["places_details_enterprise spot_details"]);
  assert.deepEqual(h.summary(), [
    "places_details_enterprise spot_details v2 attempt",
    "places_details_enterprise spot_details v2 success",
  ]);
  assert.deepEqual(lines, []);
});

Deno.test("details: closed, regular-only and unknown hours", async () => {
  const run = async (overrides: Record<string, unknown>) => {
    const h = handler(() => Response.json(place(overrides)));
    const { place: p } = await (await h.handle(details(ID))).json();
    assert.equal(h.calls.length, 1);
    return p;
  };
  // Explicit "closed now" wins over regular hours that say open.
  const closed = await run({
    currentOpeningHours: {
      openNow: false,
      periods: [{
        open: { day: 3, hour: 12, minute: 30 },
        close: { day: 3, hour: 22, minute: 0 },
      }],
    },
  });
  assert.deepEqual(closed.currentOpeningHours, { openNow: false });
  assert.deepEqual(closed.regularOpeningHours, { openNow: true });
  assert.equal(closed.hoursLabel, "opens 12:30pm");
  assert.equal(closed.hoursKnown, true);

  // Regular hours fill in when current status is missing.
  const regularOnly = await run({ currentOpeningHours: undefined });
  assert.equal(regularOnly.currentOpeningHours, null);
  assert.deepEqual(regularOnly.regularOpeningHours, { openNow: true });
  assert.equal(regularOnly.hoursLabel, "closes 10pm");
  assert.equal(regularOnly.hoursKnown, true);

  // Neither: "Hours unavailable" on the phone, never open.
  for (
    const unknown of [
      { currentOpeningHours: undefined, regularOpeningHours: undefined },
      { currentOpeningHours: {}, regularOpeningHours: { periods } },
    ]
  ) {
    const p = await run(unknown);
    assert.equal(p.currentOpeningHours, null);
    assert.equal(p.regularOpeningHours, null);
    assert.equal(p.hoursLabel, null);
    assert.equal(p.hoursKnown, false);
    assert.deepEqual(p.reviews, []);
    assert.equal(p.highlightedReview, null);
  }
  const noAddress = await run({ formattedAddress: undefined });
  assert.equal(noAddress.formattedAddress, null);
});

Deno.test("details: a gone or invalid ID is 404 not_found after one call", async () => {
  const answers: Parameters<typeof recorder>[0][] = [
    () => googleError(404, "NOT_FOUND"),
    () => new Response("<html>not found", { status: 404 }),
    () => googleError(400, "INVALID_ARGUMENT"),
  ];
  for (const respond of answers) {
    const h = handler(respond);
    const { result: res, lines } = await captureConsole(() =>
      h.handle(details(ID))
    );
    assert.equal(res.status, 404);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), {
      error: "Place not found",
      code: "not_found",
    });
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.summary().slice(1), [
      "places_details_enterprise spot_details v2 empty",
    ]);
    assert.deepEqual(lines, []);
    for (const secret of SECRETS) assert(!text.includes(secret));
  }
});

Deno.test("details: provider failures and unexpected places are 502, never not_found", async () => {
  const answers: Parameters<typeof recorder>[0][] = [
    () => googleError(403, "PERMISSION_DENIED"),
    () => googleError(429, "RESOURCE_EXHAUSTED"),
    () => googleError(400, "FAILED_PRECONDITION"),
    () => new Response(SECRET_BODY, { status: 500 }),
    () => new Response("<html>" + SECRET_BODY),
    () => Response.json([place()]),
    // Without refresh the ID must come back unchanged.
    () => Response.json(place({ id: NEW_ID })),
    () => Response.json(place({ id: "bad id" })),
    () => Response.json(place({ id: undefined })),
    () => Response.json(place({ displayName: undefined })),
    () => Response.json(place({ displayName: { text: "" } })),
    () => Response.json(place({ location: undefined })),
    () => Response.json(place({ location: { latitude: 95, longitude: 0 } })),
    () => {
      throw new TypeError("error sending request AIzaSyFAKE-SECRET-0000");
    },
    hang,
  ];
  for (const respond of answers) {
    const h = handler(respond, { timeoutMs: 10 });
    const { result: res, lines } = await captureConsole(() =>
      h.handle(details(ID))
    );
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), {
      error: "Internal server error",
      code: "upstream_failed",
    });
    assert.equal(h.calls.length, 1, "no automatic paid retries");
    for (const secret of [...SECRETS, ID, NEW_ID]) {
      assert(!lines.join("\n").includes(secret), `logged ${secret}`);
      assert(!text.includes(secret));
    }
  }
});

Deno.test("details refresh: one free IDs-only call, then Details on the replaced ID", async () => {
  const h = handler((url, init) => {
    const mask = new Headers(init.headers).get("X-Goog-FieldMask");
    return mask === "id"
      ? Response.json({ id: NEW_ID })
      : Response.json(place({ id: NEW_ID }));
  });
  const res = await h.handle(details(ID, { refresh: true }));
  assert.equal(res.status, 200);
  const { place: p } = await res.json();
  assert.equal(p.id, NEW_ID);
  assert.equal(p.hoursKnown, true);
  assert.equal(h.calls.length, 2);
  const [ids, full] = h.calls;
  assert.equal(new URL(ids.url).pathname, `/v1/places/${ID}`);
  assert.equal(ids.headers.get("X-Goog-FieldMask"), "id");
  assert.equal(ids.init.method, "GET");
  assert.equal(new URL(full.url).pathname, `/v1/places/${NEW_ID}`);
  assert.equal(
    full.headers.get("X-Goog-FieldMask"),
    "id,displayName,formattedAddress,location,currentOpeningHours," +
      "regularOpeningHours,attributions",
  );
  assert.deepEqual(h.reservations, [
    "places_details_ids spot_details",
    "places_details_enterprise spot_details",
  ]);
  assert.deepEqual(h.summary(), [
    "places_details_ids spot_details v2 attempt",
    "places_details_ids spot_details v2 success",
    "places_details_enterprise spot_details v2 attempt",
    "places_details_enterprise spot_details v2 success",
  ]);

  // An unchanged ID still costs the same two calls.
  const same = handler((_url, init) =>
    new Headers(init.headers).get("X-Goog-FieldMask") === "id"
      ? Response.json({ id: ID })
      : Response.json(place())
  );
  assert.equal((await same.handle(details(ID, { refresh: true }))).status, 200);
  assert.equal(same.calls.length, 2);

  // A gone ID stops after the free call.
  const gone = handler(() => googleError(404, "NOT_FOUND"));
  const missing = await gone.handle(details(ID, { refresh: true }));
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "not_found");
  assert.equal(gone.calls.length, 1);
  assert.deepEqual(gone.reservations, ["places_details_ids spot_details"]);

  // A malformed replacement ID is a failure, before any paid call.
  const odd = handler(() => Response.json({ id: "../other" }));
  assert.equal((await odd.handle(details(ID, { refresh: true }))).status, 502);
  assert.equal(odd.calls.length, 1);

  // refresh false or absent: Details only.
  for (const extra of [{}, { refresh: false }, { refresh: null }]) {
    const once = handler(() => Response.json(place()));
    assert.equal((await once.handle(details(ID, extra))).status, 200);
    assert.equal(once.calls.length, 1);
  }
});

Deno.test("details: malformed IDs and flags are 400 with no reservation or call", async () => {
  const h = handler(() => Response.json(place()));
  for (
    const id of [
      undefined,
      null,
      42,
      "",
      "bad id",
      "a/b",
      "../places:searchText",
      "ChIJ%2F",
      "ChIJ?x=1",
      "x".repeat(513),
      "é",
    ]
  ) {
    const res = await h.handle(details(id));
    assert.equal(res.status, 400, String(id));
    assert.deepEqual(await res.json(), {
      error: "Invalid placeId",
      code: "invalid_request",
    });
  }
  for (const refresh of ["true", 1, {}]) {
    const res = await h.handle(details(ID, { refresh }));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "invalid_request");
  }
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.reservations, []);

  // The longest valid ID is one path segment.
  const long = "A".repeat(512);
  const ok = handler(() => Response.json(place({ id: long })));
  assert.equal((await ok.handle(details(long))).status, 200);
  assert.equal(new URL(ok.calls[0].url).pathname, `/v1/places/${long}`);
});

Deno.test("spot_find and spot_details switched off are 503 disabled with no call", async () => {
  for (const request of [() => find("joe's pizza"), () => details(ID)]) {
    const h = handler(() => Response.json(place()), {
      guard: guardSpy(DISABLED),
    });
    const res = await h.handle(request());
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("Retry-After"), null);
    assert.deepEqual(await res.json(), {
      error: "Internal server error",
      code: "disabled",
    });
    assert.equal(h.calls.length, 0);
  }
  // With refresh, a switched-off operation stops before the free call too.
  const off = handler(() => Response.json(place()), {
    guard: guardSpy(DISABLED),
  });
  assert.equal((await off.handle(details(ID, { refresh: true }))).status, 503);
  assert.deepEqual(off.reservations, ["places_details_ids spot_details"]);
  assert.equal(off.calls.length, 0);

  // Details SKU off, refresh allowed: the free call ran, Details did not.
  const paidOff = handler(() => Response.json({ id: ID }), {
    guard: guardSpy((sku) =>
      sku === "places_details_enterprise" ? DISABLED : OBSERVE
    ),
  });
  assert.equal(
    (await paidOff.handle(details(ID, { refresh: true }))).status,
    503,
  );
  assert.equal(paidOff.calls.length, 1);
});

Deno.test("a cap is 429 with Retry-After; no guard or no key fails closed", async () => {
  for (const request of [() => find("joe's pizza"), () => details(ID)]) {
    const h = handler(() => Response.json(place()), {
      guard: guardSpy(EXHAUSTED),
    });
    const res = await h.handle(request());
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("Retry-After"), "3600");
    assert.deepEqual(await res.json(), {
      error: "Too many requests",
      code: "budget_exhausted",
    });
    assert.equal(h.calls.length, 0);
  }

  const { fetcher, calls } = recorder(() => Response.json(place()));
  const unguarded = createSpotHandler({
    googleKey: "test-google-key",
    fetcher,
  });
  for (const request of [find("joe's pizza"), details(ID)]) {
    const res = await unguarded(request);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "guard_unavailable");
  }
  assert.equal(calls.length, 0);

  const keyless = handler(() => Response.json(place()), { googleKey: "" });
  for (const request of [find("joe's pizza"), details(ID)]) {
    const res = await keyless.handle(request);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "disabled");
  }
  assert.equal(keyless.calls.length + keyless.reservations.length, 0);
});

Deno.test("find failures are 502 and never log the query, origin or key", async () => {
  const failures: Parameters<typeof recorder>[0][] = [
    () => new Response(SECRET_BODY, { status: 400 }),
    () => Response.json({ places: "secret-dish-xyz" }),
    () => new Response("<html>" + SECRET_BODY),
    hang,
  ];
  for (const respond of failures) {
    const h = handler(respond, { timeoutMs: 10 });
    const { result, lines } = await captureConsole(() =>
      h.handle(
        find("secret-dish-xyz", { latitude: 40.7128, longitude: -74.006 }),
      )
    );
    assert.equal(result.status, 502);
    const text = await result.text();
    assert.deepEqual(JSON.parse(text), {
      error: "Internal server error",
      code: "upstream_failed",
    });
    assert.equal(h.calls.length, 1);
    for (const secret of SECRETS) {
      assert(!lines.join("\n").includes(secret), `logged ${secret}`);
      assert(!text.includes(secret));
    }
  }
});

Deno.test("method, preflight and the burst filter", async () => {
  const h = handler(() => Response.json({ places: [] }));
  assert.equal(
    (await h.handle(new Request("https://t.invalid", { method: "OPTIONS" })))
      .status,
    200,
  );
  assert.equal((await h.handle(new Request("https://t.invalid"))).status, 405);
  const ip = crypto.randomUUID();
  for (let i = 0; i < 20; i++) {
    await h.handle(post({ action: "find", query: "pizza", ...origin }, {}, ip));
  }
  const res = await h.handle(
    post({ action: "find", query: "pizza", ...origin }, {}, ip),
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "60");
  assert.deepEqual(await res.json(), {
    error: "Too many requests",
    code: "rate_limited",
  });
  assert.equal(h.calls.length, 20);
});
