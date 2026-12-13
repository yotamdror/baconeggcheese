// deno test supabase/functions/places-proxy/handler_test.ts
// The handler injects both network boundaries, so tests need no env or network permissions.
import assert from "node:assert/strict";
import { createPlacesHandler } from "./handler.ts";
import { isGoogle, meterSpy } from "../_shared/testing.ts";

const center = { latitude: 40.75, longitude: -73.98 };
const nearby = {
  id: "1",
  displayName: { text: "Corner shop" },
  location: center,
  currentOpeningHours: { openNow: true },
};

function fixture(response: unknown, status = 200) {
  const lookups: string[] = [];
  const calls: {
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
  }[] = [];
  const { meter, summary } = meterSpy();
  const handle = createPlacesHandler({
    meter,
    googleKey: "test-google",
    supabaseUrl: "https://example.invalid",
    anonKey: "test-anon",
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
      return Promise.resolve(Response.json(response, { status }));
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
  assert(!call.headers.get("X-Goog-FieldMask")?.includes("reviews"));
  assert.deepEqual(call.body, {
    textQuery: "chopped cheese sandwich",
    locationBias: { circle: { center, radius: 1200 } },
    openNow: true,
    rankPreference: "DISTANCE",
    maxResultCount: 10,
    languageCode: "en",
  });
});

Deno.test("built-ins keep the legacy search and review response without location analytics", async () => {
  for (const category of ["bec", "pizza", "bagel"]) {
    const text = "bagel, egg and cheese, pizza";
    const { request, lookups, calls } = fixture({
      places: [{
        ...nearby,
        reviews: [{
          text: { text },
          authorAttribution: { displayName: "Sam" },
        }],
      }],
    });
    const res = await request(category);
    const { places } = await res.json();
    assert.deepEqual(places[0].highlightedReview, { text, author: "Sam" });
    assert.deepEqual(places[0].reviews, [{ text, author: "Sam" }]);
    assert.deepEqual(lookups, []);
    assert.equal(calls.length, 2);
    const [google, usage] = calls;
    assert(google.headers.get("X-Goog-FieldMask")?.includes("places.reviews"));
    assert.equal(google.body.rankPreference, "DISTANCE");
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
    "places_text_enterprise_atmosphere food_search legacy attempt",
    "places_text_enterprise_atmosphere food_search legacy success",
    "places_nearby_enterprise_atmosphere food_search v2 attempt",
    "places_nearby_enterprise_atmosphere food_search v2 success",
    "places_text_enterprise food_search legacy attempt",
    "places_text_enterprise food_search legacy success",
  ]);
  assert.equal(calls.filter(isGoogle).length, 3);
  assert.equal(calls.length, 5); // Plus two usage_events writes.
});
