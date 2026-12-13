// deno test supabase/functions/places-proxy/handler_test.ts
// The handler injects both network boundaries, so tests need no env or network permissions.
import assert from "node:assert/strict";
import { createPlacesHandler } from "./handler.ts";
import {
  captureConsole,
  isGoogle,
  meterSpy,
  SECRET_BODY,
  SECRETS,
} from "../_shared/testing.ts";

// The only fields any path may request. No reviews, rating, price, Maps URI.
const MASK = "places.id,places.displayName,places.formattedAddress," +
  "places.location,places.currentOpeningHours.openNow," +
  "places.currentOpeningHours.periods,places.regularOpeningHours.openNow," +
  "places.regularOpeningHours.periods,places.attributions";

const center = { latitude: 40.75, longitude: -73.98 };
const nearby = {
  id: "1",
  displayName: { text: "Corner shop" },
  location: center,
  currentOpeningHours: { openNow: true },
};

function fixture(
  response: unknown,
  status = 200,
  options: { clock?: () => number } = {},
) {
  const lookups: string[] = [];
  const calls: {
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
  }[] = [];
  const { meter, summary } = meterSpy();
  const handle = createPlacesHandler({
    meter,
    ...options,
    googleKey: "test-google",
    supabaseUrl: "https://example.invalid",
    usageKey: "test-service",
    lookupFood: (key) => {
      lookups.push(key);
      if (key === "unavailable") throw new Error("lookup failed");
      return Promise.resolve(
        key === "chopped-cheese"
          ? { key, search: "chopped cheese sandwich" }
          : null,
      );
    },
    fetcher: (url, init) => {
      calls.push({
        url,
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body)),
      });
      return Promise.resolve(
        typeof response === "string"
          ? new Response(response, { status })
          : Response.json(response, { status }),
      );
    },
  });

  const ip = crypto.randomUUID();
  function request(
    category: unknown,
    coordinates: Record<string, unknown> = center,
    headers: Record<string, string> = {},
  ) {
    return handle(
      new Request("https://test.invalid", {
        method: "POST",
        headers: { "x-forwarded-for": ip, ...headers },
        body: JSON.stringify({
          ...coordinates,
          category,
          textQuery: "untrusted",
          search: "untrusted",
        }),
      }),
    );
  }
  return { request, calls, lookups, summary };
}

Deno.test("registered ID uses the catalog query and only returns confirmed open places within 1200 m", async () => {
  // On this meridian 0.0107 degrees is ~1190 m, 0.0109 degrees is ~1212 m.
  const place = (id: string, delta: number) => ({
    ...nearby,
    id,
    location: { ...center, latitude: center.latitude + delta },
  });
  const regular = { openNow: true };
  const { request, lookups, calls } = fixture({
    places: [
      place("in", 0.0107),
      place("out", 0.0109),
      {
        ...nearby,
        location: { ...center, longitude: center.longitude + 0.015 },
      },
      { ...nearby, currentOpeningHours: undefined },
      {
        ...nearby,
        currentOpeningHours: { openNow: false },
        regularOpeningHours: regular,
      },
      { ...nearby, currentOpeningHours: { openNow: "true" } },
      { ...nearby, location: null },
      { ...nearby, displayName: {} },
      { ...nearby, displayName: { text: ["invalid"] } },
      { ...nearby, id: 12 },
      { ...nearby, location: { latitude: "40.75", longitude: -73.98 } },
      {
        ...nearby,
        id: "regular",
        currentOpeningHours: {},
        regularOpeningHours: regular,
      },
    ],
  });
  const res = await request("chopped-cheese");
  assert.equal(res.status, 200);
  const { places } = await res.json();
  assert.deepEqual(places.map((p: { id: string }) => p.id), ["in", "regular"]);
  assert.equal(places[0].hoursLabel, null);
  assert.deepEqual(lookups, ["chopped-cheese"]);
  assert.equal(calls.length, 1); // No custom usage_events writes.
  const [call] = calls;
  assert.equal(call.url, "https://places.googleapis.com/v1/places:searchText");
  assert.equal(call.headers.get("X-Goog-Api-Key"), "test-google");
  assert.equal(call.headers.get("X-Goog-FieldMask"), MASK);
  assert.deepEqual(call.body, {
    textQuery: "chopped cheese sandwich",
    locationBias: { circle: { center, radius: 1200 } },
    openNow: true,
    rankPreference: "DISTANCE",
    maxResultCount: 10,
    languageCode: "en",
  });
});

Deno.test("built-ins keep the legacy search without fetching or returning reviews", async () => {
  for (const category of ["bec", "pizza", "bagel"]) {
    const text = "bagel, egg and cheese, pizza";
    const { request, lookups, calls } = fixture({
      places: [{
        ...nearby,
        rating: 4.5,
        priceLevel: "PRICE_LEVEL_INEXPENSIVE",
        googleMapsUri: "https://maps.google.com/?cid=1",
        reviews: [{
          text: { text },
          authorAttribution: { displayName: "Sam" },
        }],
      }],
    });
    const res = await request(category);
    const { places } = await res.json();
    assert.equal(places[0].highlightedReview, null);
    assert.deepEqual(places[0].reviews, []);
    for (const dropped of ["rating", "priceLevel", "googleMapsUri"]) {
      assert(!(dropped in places[0]), dropped);
    }
    assert.deepEqual(lookups, []);
    assert.equal(calls.length, 2);
    const [google, usage] = calls;
    assert.equal(google.headers.get("X-Goog-FieldMask"), MASK);
    assert.equal(google.body.rankPreference, "DISTANCE");
    assert.equal(google.body.maxResultCount, 10);
    assert.equal(google.body.openNow, undefined);
    if (category === "pizza") {
      assert(google.url.endsWith(":searchNearby"));
      assert.deepEqual(google.body.includedTypes, ["pizza_restaurant"]);
      assert.deepEqual(google.body.locationRestriction, {
        circle: { center, radius: 1200 },
      });
    } else {
      assert(google.url.endsWith(":searchText"));
      assert.equal(
        google.body.textQuery,
        category === "bec" ? "bacon egg and cheese" : "bagel",
      );
    }
    assert.equal(usage.url, "https://example.invalid/rest/v1/usage_events");
    assert.deepEqual(usage.body, { category, result_count: 1 });
  }
});

Deno.test("all four paths send the exact allowed mask, never a wildcard", async () => {
  const { request, calls, summary } = fixture({ places: [] });
  for (const category of ["bec", "bagel", "pizza", "chopped-cheese"]) {
    assert.equal((await request(category)).status, 200);
  }
  const google = calls.filter(isGoogle);
  assert.deepEqual(
    google.map((c) => new URL(c.url).pathname),
    [
      "/v1/places:searchText",
      "/v1/places:searchText",
      "/v1/places:searchNearby",
      "/v1/places:searchText",
    ],
  );
  for (const call of google) {
    const mask = call.headers.get("X-Goog-FieldMask") ?? "";
    assert.equal(mask, MASK);
    assert(!mask.includes("*"));
  }
  assert.deepEqual(
    summary().filter((line) => line.endsWith("attempt")),
    [
      "places_text_enterprise food_search legacy attempt",
      "places_text_enterprise food_search legacy attempt",
      "places_nearby_enterprise food_search legacy attempt",
      "places_text_enterprise food_search legacy attempt",
    ],
  );
});

// Saturday 12 December 2026, 3:00pm in New York.
const SATURDAY_3PM = Date.parse("2026-12-12T20:00:00Z");
const openUntil11 = {
  openNow: true,
  periods: [{
    open: { day: 6, hour: 7, minute: 0 },
    close: { day: 6, hour: 23, minute: 0 },
  }],
};
const closedUntilSunday = {
  openNow: false,
  periods: [{
    open: { day: 0, hour: 8, minute: 30 },
    close: { day: 0, hour: 14, minute: 0 },
  }],
};

Deno.test("open, closed and unknown hours: current wins, regular fills in, unknown is never open", async () => {
  const cases = [
    {
      id: "current-open",
      currentOpeningHours: openUntil11,
      regularOpeningHours: closedUntilSunday,
    },
    {
      id: "current-closed",
      currentOpeningHours: closedUntilSunday,
      regularOpeningHours: openUntil11,
    },
    { id: "regular-only", regularOpeningHours: openUntil11 },
    {
      id: "current-unknown",
      currentOpeningHours: { periods: [] },
      regularOpeningHours: openUntil11,
    },
    { id: "no-hours" },
  ].map((p) => ({ ...nearby, currentOpeningHours: undefined, ...p }));
  const custom = fixture({ places: cases }, 200, { clock: () => SATURDAY_3PM });
  const labels = Object.fromEntries(
    (await (await custom.request("chopped-cheese")).json()).places.map(
      (p: { id: string; hoursLabel: string }) => [p.id, p.hoursLabel],
    ),
  );
  assert.deepEqual(labels, {
    "current-open": "closes 11pm",
    "regular-only": "closes 11pm",
    "current-unknown": "closes 11pm",
  });

  // Built-ins return everything; the phone filters with the same precedence.
  const builtIn = fixture({ places: cases }, 200, {
    clock: () => SATURDAY_3PM,
  });
  const places = (await (await builtIn.request("bec")).json()).places;
  assert.deepEqual(
    places.map((p: { hoursLabel: string | null }) => p.hoursLabel),
    ["closes 11pm", "opens 8:30am", "closes 11pm", null, null],
  );
  assert.deepEqual(places[4].currentOpeningHours, undefined);
});

Deno.test("legacy apps decode the response; only the documented keys are sent", async () => {
  const { request } = fixture({
    places: [{
      ...nearby,
      formattedAddress: "1 Main St",
      regularOpeningHours: { openNow: true },
      attributions: [
        { provider: "Example Maps", providerUri: "https://example.com" },
        { provider: "No link" },
        { providerUri: "https://dropped.example" },
        "junk",
      ],
      reviews: [{ text: { text: "egg and cheese" } }],
      rating: 4,
      editorialSummary: { text: "unrequested" },
    }],
  });
  const text = await (await request("bec")).text();
  const { places } = JSON.parse(text);
  assert.deepEqual(Object.keys(places[0]).sort(), [
    "attributions",
    "currentOpeningHours",
    "displayName",
    "formattedAddress",
    "highlightedReview",
    "hoursLabel",
    "id",
    "location",
    "regularOpeningHours",
    "reviews",
  ]);
  assert.deepEqual(places[0].attributions, [
    { provider: "Example Maps", providerUri: "https://example.com" },
    { provider: "No link" },
  ]);
  decodeLegacyPlace(places[0]);
  // A place without hours or an address still decodes (both are optional).
  const bare = fixture({
    places: [{ ...nearby, currentOpeningHours: undefined }],
  });
  decodeLegacyPlace((await (await bare.request("pizza")).json()).places[0]);
});

Deno.test("a Google error body with secrets is neither logged nor returned", async () => {
  for (const status of [400, 403, 500]) {
    const { request, calls } = fixture(SECRET_BODY, status);
    const { result, lines } = await captureConsole(() =>
      request("chopped-cheese", { latitude: 40.7128, longitude: -74.006 })
    );
    const text = await result.text();
    assert.equal(result.status, 502);
    assert.deepEqual(JSON.parse(text), {
      error: "Place search unavailable",
      code: "upstream_failed",
    });
    assert.equal(calls.length, 1);
    for (const secret of [...SECRETS, "test-google", "test-anon"]) {
      assert(!lines.join("\n").includes(secret), `logged ${secret}`);
      assert(!text.includes(secret));
    }
  }
});

// Mirrors Place in BEC/BEC/Models.swift (shipped builds): required id,
// displayName.text and location; everything else optional.
function decodeLegacyPlace(p: Record<string, unknown>) {
  const opt = (v: unknown, check: (v: unknown) => boolean) =>
    v === undefined || v === null || check(v);
  const str = (v: unknown) => typeof v === "string";
  const num = (v: unknown) => typeof v === "number";
  const obj = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  const hours = (v: unknown) =>
    obj(v) &&
    opt((v as { openNow?: unknown }).openNow, (o) => typeof o === "boolean");
  const review = (v: unknown) =>
    obj(v) && str((v as { text?: unknown }).text) &&
    str((v as { author?: unknown }).author);
  assert(str(p.id), "id");
  assert(obj(p.displayName) && str((p.displayName as { text: unknown }).text));
  const loc = p.location as { latitude: unknown; longitude: unknown };
  assert(obj(loc) && num(loc.latitude) && num(loc.longitude), "location");
  assert(opt(p.formattedAddress, str), "formattedAddress");
  assert(opt(p.rating, num), "rating");
  assert(opt(p.googleMapsUri, str), "googleMapsUri");
  assert(opt(p.hoursLabel, str), "hoursLabel");
  assert(opt(p.currentOpeningHours, hours), "currentOpeningHours");
  assert(opt(p.regularOpeningHours, hours), "regularOpeningHours");
  assert(opt(p.highlightedReview, review), "highlightedReview");
  assert(
    opt(p.reviews, (r) => Array.isArray(r) && r.every(review)),
    "reviews",
  );
}

Deno.test("reject malformed category IDs and coordinates before accessing the catalog", async () => {
  const { request, calls, lookups } = fixture({});
  for (
    const key of [
      "",
      "Sushi",
      "a--b",
      "-sushi",
      "sushi-",
      "to_string",
      "a".repeat(65),
      [],
      null,
      "a b",
    ]
  ) {
    assert.equal((await request(key)).status, 400);
  }
  for (
    const bad of [{}, { latitude: "0" }, { latitude: 91 }, { longitude: -181 }]
  ) {
    const coords = Object.keys(bad).length ? { ...center, ...bad } : {};
    assert.equal((await request("chopped-cheese", coords)).status, 400);
  }
  assert.deepEqual(lookups, []);
  assert.deepEqual(calls, []);
});

Deno.test("unknown and unavailable categories never fall back to arbitrary text search", async () => {
  const { request, calls, lookups } = fixture({});
  for (const key of ["constructor", "dumplings", "a".repeat(64)]) {
    assert.equal((await request(key)).status, 400);
  }
  assert.equal((await request("unavailable")).status, 502);
  assert.equal(lookups.length, 4);
  assert.deepEqual(calls, []);
});

Deno.test("distinguish successful empty searches from upstream errors", async () => {
  const empty = await fixture({}).request("chopped-cheese");
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { places: [] });
  const failure = await fixture({ error: "upstream details" }, 429).request(
    "chopped-cheese",
  );
  assert.equal(failure.status, 502);
  assert.deepEqual(await failure.json(), {
    error: "Place search unavailable",
    code: "upstream_failed",
  });
});

Deno.test("limit requests before catalog lookup and Google search", async () => {
  const { request, calls, lookups } = fixture({});
  for (let i = 0; i < 20; i++) {
    assert.equal((await request("chopped-cheese")).status, 200);
  }
  assert.equal((await request("chopped-cheese")).status, 429);
  assert.equal(lookups.length, 20);
  assert.equal(calls.length, 20);
});

Deno.test("meters each Google search by billed SKU, never the analytics write", async () => {
  const { request, calls, summary } = fixture({ places: [nearby] });
  await request("bec");
  await request("pizza", center, { "x-bec-client": "2" });
  await request("chopped-cheese");
  await request("Sushi");
  assert.deepEqual(summary(), [
    "places_text_enterprise food_search legacy attempt",
    "places_text_enterprise food_search legacy success",
    "places_nearby_enterprise food_search v2 attempt",
    "places_nearby_enterprise food_search v2 success",
    "places_text_enterprise food_search legacy attempt",
    "places_text_enterprise food_search legacy success",
  ]);
  assert.equal(calls.filter(isGoogle).length, 3);
  assert.equal(calls.length, 5); // Plus two usage_events writes.
});
