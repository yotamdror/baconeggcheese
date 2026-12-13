// deno test supabase/functions/maps-proxy/handler_test.ts
import assert from "node:assert/strict";
import { createMapsHandler } from "./handler.ts";
import {
  captureConsole,
  hang,
  meterSpy,
  post,
  recorder,
  SECRET_BODY,
  SECRETS,
} from "../_shared/testing.ts";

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
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=300");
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
