// deno test supabase/functions/_shared/googleMeter_test.ts
import assert from "node:assert/strict";
import {
  background,
  clientBucket,
  latencyBucket,
  type MeterEvent,
  placesSku,
  statusClass,
} from "./googleMeter.ts";
import { startGoogle } from "./google.ts";
import { post, recorder } from "./testing.ts";

Deno.test("Places SKU follows the endpoint and the highest field tier", () => {
  const base = "places.id,places.displayName,places.location";
  const hours = base + ",places.currentOpeningHours.openNow";
  assert.equal(placesSku("searchText", "places.id"), "places_text_ids");
  assert.equal(
    placesSku("searchText", "places.id,places.attributions"),
    "places_text_ids",
  );
  assert.equal(placesSku("searchText", base), "places_text_pro");
  assert.equal(
    placesSku("searchText", base + ",places.attributions"),
    "places_text_pro",
  );
  assert.equal(placesSku("searchText", hours), "places_text_enterprise");
  assert.equal(placesSku("searchNearby", hours), "places_nearby_enterprise");
  assert.equal(
    placesSku("searchText", hours + ",places.reviews"),
    "places_text_enterprise_atmosphere",
  );
  assert.equal(
    placesSku("searchNearby", hours + ",places.reviews"),
    "places_nearby_enterprise_atmosphere",
  );
  // An unrecognized field is never metered as cheaper than it might be.
  assert.equal(
    placesSku("searchText", base + ",places.servesBreakfast"),
    "places_text_enterprise_atmosphere",
  );
  assert.throws(() => placesSku("searchNearby", base));
});

Deno.test("bounded labels for client, status and latency", () => {
  const req = (value?: string) =>
    new Request("https://t.invalid", {
      headers: value === undefined ? {} : { "x-bec-client": value },
    });
  assert.equal(clientBucket(req("2")), "v2");
  assert.equal(clientBucket(req()), "legacy");
  for (const other of ["1", "3", "2.0", "ios-18.2 build 7", ""]) {
    assert.equal(clientBucket(req(other)), "legacy");
  }
  assert.deepEqual([200, 302, 404, 503, 0].map(statusClass), [
    "2xx",
    "3xx",
    "4xx",
    "5xx",
    "other",
  ]);
  assert.deepEqual(
    [0, 249, 250, 999, 1999, 4999, 5000, 60000].map(latencyBucket),
    [
      "lt250",
      "lt250",
      "lt500",
      "lt1000",
      "lt2000",
      "lt5000",
      "ge5000",
      "ge5000",
    ],
  );
});

Deno.test("background writes use EdgeRuntime.waitUntil and swallow failures", async () => {
  const g = globalThis as { EdgeRuntime?: unknown };
  const kept: Promise<unknown>[] = [];
  g.EdgeRuntime = { waitUntil: (p: Promise<unknown>) => kept.push(p) };
  try {
    background(() => Promise.reject(new Error("db down")));
    background(() => {
      throw new Error("sync failure");
    });
    assert.equal(kept.length, 1);
    await kept[0]; // Settles without rejecting.
  } finally {
    delete g.EdgeRuntime;
  }
  background(() => Promise.reject(new Error("no runtime"))); // No throw.
});

Deno.test("a slow or failing meter never delays or fails the request", async () => {
  const { fetcher } = recorder(() => Response.json({ ok: true }));
  for (
    const meter of [
      () => new Promise<never>(() => {}),
      () => Promise.reject(new Error("db down")),
      () => {
        throw new Error("sync");
      },
    ]
  ) {
    const google = startGoogle(
      { googleKey: "k", fetcher, meter },
      post({}),
    );
    const value = await google.call({
      sku: "directions",
      operation: "directions_legacy",
      url: "https://maps.googleapis.com/x",
      timeoutMs: 100,
    }, async (res) => ({ outcome: "success", value: await res.json() }));
    assert.deepEqual(value, { ok: true });
    google.flush();
  }
});

Deno.test("latency and status are measured per dispatch with the injected clock", async () => {
  let now = 1_000;
  const events: MeterEvent[] = [];
  const { fetcher } = recorder(() => {
    now += 1_234;
    return new Response("nope", { status: 503 });
  });
  const google = startGoogle({
    googleKey: "k",
    fetcher,
    clock: () => now,
    meter: (batch) => Promise.resolve(events.push(...batch)),
  }, post({}, { "x-bec-client": "2" }));
  await assert.rejects(google.call({
    sku: "static_maps",
    operation: "maps_legacy",
    url: "https://maps.googleapis.com/x",
    timeoutMs: 100,
  }, (res) => {
    if (!res.ok) throw new Error("bad");
    return Promise.resolve({ outcome: "success", value: null });
  }));
  google.flush();
  assert.deepEqual(events, [
    {
      sku: "static_maps",
      operation: "maps_legacy",
      client: "v2",
      outcome: "attempt",
      status_class: "none",
      latency: "none",
    },
    {
      sku: "static_maps",
      operation: "maps_legacy",
      client: "v2",
      outcome: "failure",
      status_class: "5xx",
      latency: "lt2000",
    },
  ]);
});
