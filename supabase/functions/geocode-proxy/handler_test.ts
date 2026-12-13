// deno test supabase/functions/geocode-proxy/handler_test.ts
import assert from "node:assert/strict";
import { createGeocodeHandler } from "./handler.ts";
import {
  captureConsole,
  hang,
  meterSpy,
  post,
  recorder,
  SECRET_BODY,
  SECRETS,
} from "../_shared/testing.ts";

const place = {
  id: "ChIJ-flatiron",
  displayName: { text: "Flatiron Building" },
  formattedAddress: "175 5th Ave, New York, NY 10010, USA",
  location: { latitude: 40.7411, longitude: -73.9897 },
  attributions: [{ provider: "Example", providerUri: "https://e.example" }],
};

function handler(
  respond: Parameters<typeof recorder>[0],
  options: { googleKey?: string; timeoutMs?: number } = {},
) {
  const { fetcher, calls } = recorder(respond);
  const { meter, summary } = meterSpy();
  const handle = createGeocodeHandler({
    googleKey: "test-google-key",
    fetcher,
    meter,
    ...options,
  });
  return { handle, calls, summary };
}

Deno.test("one Text Search with the exact mask; legacy body plus placeId and attributions", async () => {
  const { handle, calls } = handler(() =>
    Response.json({
      places: [
        place,
        { ...place, location: undefined },
        { ...place, location: { latitude: "40", longitude: -73 } },
        { location: { latitude: 40.7, longitude: -73.9 } },
      ],
    })
  );
  const res = await handle(post({ query: "  flatiron  " }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    results: [
      {
        name: "Flatiron Building",
        address: "175 5th Ave, New York, NY 10010, USA",
        latitude: 40.7411,
        longitude: -73.9897,
        placeId: "ChIJ-flatiron",
        attributions: [{
          provider: "Example",
          providerUri: "https://e.example",
        }],
      },
      {
        name: "",
        address: "",
        latitude: 40.7,
        longitude: -73.9,
        attributions: [],
      },
    ],
  });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://places.googleapis.com/v1/places:searchText");
  assert.equal(call.headers.get("X-Goog-Api-Key"), "test-google-key");
  assert.equal(
    call.headers.get("X-Goog-FieldMask"),
    "places.id,places.displayName,places.formattedAddress,places.location," +
      "places.attributions",
  );
  assert.deepEqual(call.body, {
    textQuery: "flatiron",
    locationBias: {
      circle: {
        center: { latitude: 40.78, longitude: -73.97 },
        radius: 12000,
      },
    },
    maxResultCount: 5,
    languageCode: "en",
    regionCode: "US",
  });
  assert.equal(call.init.redirect, "error");
  assert(call.init.signal instanceof AbortSignal);
});

Deno.test("blank queries answer empty without dispatch; long queries are cut", async () => {
  const { handle, calls } = handler(() => Response.json({}));
  assert.deepEqual(await (await handle(post({ query: "   " }))).json(), {
    results: [],
  });
  assert.equal(calls.length, 0);
  const empty = await handle(post({ query: "x".repeat(300) }));
  assert.deepEqual(await empty.json(), { results: [] });
  assert.equal(calls.length, 1);
  assert.equal((calls[0].body as { textQuery: string }).textQuery.length, 200);
});

Deno.test("invalid input and a missing key never reach Google", async () => {
  const { handle, calls } = handler(() => Response.json({}));
  for (const input of [{}, { query: 5 }, "nope", { query: "x".repeat(5000) }]) {
    const res = await handle(post(input));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: "Missing required field: query",
      code: "invalid_request",
    });
  }
  assert.equal((await handle(new Request("https://t.invalid"))).status, 405);
  const keyless = handler(() => Response.json({}), { googleKey: "" });
  assert.equal((await keyless.handle(post({ query: "soho" }))).status, 503);
  assert.equal(calls.length + keyless.calls.length, 0);
});

Deno.test("upstream status is checked before decoding and never logged", async () => {
  const failures: Parameters<typeof recorder>[0][] = [
    () => new Response(SECRET_BODY, { status: 400 }),
    () => new Response("<html>" + SECRET_BODY, { status: 200 }),
    () => Response.json({ places: "secret-dish-xyz" }),
    () => {
      throw new TypeError("error sending request AIzaSyFAKE-SECRET-0000");
    },
    hang,
  ];
  for (const respond of failures) {
    const { handle, calls } = handler(respond, { timeoutMs: 10 });
    const { result, lines } = await captureConsole(() =>
      handle(post({ query: "secret-dish-xyz near 40.7128,-74.0060" }))
    );
    assert.equal(result.status, 502);
    const text = await result.text();
    assert.deepEqual(JSON.parse(text), {
      error: "Internal server error",
      code: "upstream_failed",
    });
    assert.equal(calls.length, 1);
    for (const secret of SECRETS) {
      assert(!lines.join("\n").includes(secret), `logged ${secret}`);
      assert(!text.includes(secret));
    }
  }
});

Deno.test("meters manual lookups as Text Search Pro; blank input is free", async () => {
  const ok = handler(() => Response.json({ places: [place] }));
  await ok.handle(post({ query: "flatiron" }));
  await ok.handle(post({ query: " " }));
  const empty = handler(() => Response.json({}));
  await empty.handle(post({ query: "nowhere" }));
  assert.deepEqual([...ok.summary(), ...empty.summary()], [
    "places_text_pro geocode legacy attempt",
    "places_text_pro geocode legacy success",
    "places_text_pro geocode legacy attempt",
    "places_text_pro geocode legacy empty",
  ]);
});

Deno.test("legacy decoders still read every result", async () => {
  const { handle } = handler(() => Response.json({ places: [place] }));
  const { results } = await (await handle(post({ query: "flatiron" }))).json();
  // GeocodeResult in BEC/BEC/GeocodeService.swift (shipped builds).
  const [r] = results;
  assert.equal(typeof r.name, "string");
  assert.equal(typeof r.address, "string");
  assert.equal(typeof r.latitude, "number");
  assert.equal(typeof r.longitude, "number");
});
