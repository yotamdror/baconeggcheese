import assert from "node:assert/strict";
import manifestJson from "./food-library.json" with { type: "json" };
import {
  type FoodState,
  type LibraryState,
  parseManifest,
  seedFoodLibrary,
} from "./seed-food-library.ts";

const target = "https://project.test";
const serviceKey = "test-service-key";
const manifest = parseManifest(manifestJson);

Deno.test("the reviewed manifest holds the 50-food library in drawing order", () => {
  assert.equal(manifest.keys.length, 50);
  assert.deepEqual(manifest.keys.slice(0, 6), [
    "bec",
    "bagel",
    "pizza",
    "dumplings",
    "ramen",
    "chopped-cheese",
  ]);
  assert(manifest.keys.includes("thai"));
  for (const absent of ["bao", "gyoza"]) {
    assert(!manifest.keys.includes(absent));
  }
  for (
    const bad of [
      { reviewed: "2026-12-13", keys: ["ramen", "ramen"] },
      { reviewed: "2026-12-13", keys: ["Ramen"] },
      { reviewed: "2026-12-13", keys: [] },
      { keys: ["ramen"] },
    ]
  ) assert.throws(() => parseManifest(bad), /Invalid manifest/);
});

Deno.test("offline dry run: skips, expected calls and budget, no network", async () => {
  const lines: string[] = [];
  const { plan, results } = await seedFoodLibrary({
    fetcher: () => {
      throw new Error("no network in a dry run");
    },
    log: (line) => lines.push(line),
  });
  assert.equal(plan.submit.length, 46);
  assert.deepEqual(plan.skip.map((s) => s.key), [
    "bec",
    "bagel",
    "pizza",
    "dumplings",
  ]);
  assert.deepEqual(results, []);
  const text = lines.join("\n");
  for (
    const expected of [
      "46 to draw, 4 skipped.",
      "46 claims = 46 image edits + up to 46 reviews",
      "at most 92 claims",
      "$4.60 expected, $9.20 at most",
      "$0.01317/edit, $0.61 expected, $1.21 at most",
      "At 5 claims/day: at least 10 days, up to 19 days",
      "nothing submitted",
    ]
  ) assert(text.includes(expected), expected);
});

Deno.test("apply needs an explicit safe target and a key before any request", async () => {
  let requests = 0;
  const fetcher = () => {
    requests++;
    return Promise.resolve(Response.json(null));
  };
  const log = () => {};
  for (
    const options of [
      { apply: true },
      { apply: true, target: "http://project.test", serviceKey },
      { apply: true, target: target + "/rest/v1", serviceKey },
      { apply: true, target: "https://user:pw@project.test", serviceKey },
      { apply: true, target },
      { target },
    ]
  ) {
    await assert.rejects(seedFoodLibrary({ ...options, fetcher, log }));
  }
  assert.equal(requests, 0);
});

// An in-memory project with the database's admission semantics.
function project(foods: Partial<FoodState>[], room: number) {
  const state = new Map<string, FoodState>(
    manifest.keys.map((key) => [key, {
      key,
      catalog: true,
      override: key === "dumplings",
      status: "none",
      attempt: 0,
    }]),
  );
  for (const food of foods) {
    state.set(food.key!, { ...state.get(food.key!)!, ...food });
  }
  const calls: string[] = [];
  let left = room;
  const fetcher: typeof fetch = (url, init) => {
    const name = new URL(String(url)).pathname.split("/").at(-1)!;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer " + serviceKey);
    assert.equal(init?.method, "POST");
    calls.push(name);
    const args = JSON.parse(String(init?.body));
    if (name === "food_library_state") {
      const body: LibraryState = {
        foods: args.p_keys.map((key: string) =>
          state.get(key) ??
            {
              key,
              catalog: false,
              override: false,
              status: "none",
              attempt: 0,
            }
        ),
        limits: {
          art_daily: 5,
          art_monthly: 150,
          editorial_daily: room,
          editorial_monthly: 40,
        },
        used: {
          art_today: 0,
          editorial_today: room - left,
          art_month: 0,
          editorial_month: 0,
          queued: 0,
        },
      };
      return Promise.resolve(Response.json(body));
    }
    assert.equal(name, "food_art_request_editorial");
    const food = state.get(args.p_key)!;
    if (["bec", "bagel", "pizza"].includes(food.key) || food.override) {
      return Promise.resolve(
        Response.json({ status: "ineligible", path: null }),
      );
    }
    if (food.status !== "none") {
      return Promise.resolve(
        Response.json({ status: food.status, path: null }),
      );
    }
    if (left === 0) {
      return Promise.resolve(Response.json({ status: "limited", path: null }));
    }
    left--;
    food.status = "queued";
    return Promise.resolve(Response.json({ status: "queued", path: null }));
  };
  return {
    calls,
    fetcher,
    state,
    reset: () => left = room,
  };
}

Deno.test("a dry run against a target only reads state", async () => {
  const db = project([], 3);
  const lines: string[] = [];
  const { plan } = await seedFoodLibrary({
    target,
    serviceKey,
    fetcher: db.fetcher,
    log: (line) => lines.push(line),
  });
  assert.equal(plan.submit.length, 46);
  assert.deepEqual(db.calls, ["food_library_state"]);
  assert(lines.includes("Editorial room right now: 3 of 46."));
  assert(lines.some((line) => line.startsWith("At 5 claims/day")));
});

Deno.test("apply skips what needs no drawing, stops at the allocation and replays without duplicates", async () => {
  const db = project([
    { key: "ramen", status: "ready" },
    { key: "chopped-cheese", status: "processing", attempt: 1 },
    { key: "hot-dog", status: "fallback", attempt: 2 },
    { key: "taco", override: true },
  ], 3);
  const run = async () => {
    const lines: string[] = [];
    const result = await seedFoodLibrary({
      target,
      serviceKey,
      apply: true,
      fetcher: db.fetcher,
      log: (line) => lines.push(line),
    });
    return { ...result, lines };
  };

  const first = await run();
  assert.deepEqual(first.plan.skip.map((s) => [s.key, s.reason]), [
    ["bec", "bundled original"],
    ["bagel", "bundled original"],
    ["pizza", "bundled original"],
    ["dumplings", "editorial override"],
    ["ramen", "ready"],
    ["chopped-cheese", "outstanding job (processing)"],
    ["hot-dog", "terminal failure: operator decision"],
    ["taco", "editorial override"],
  ]);
  // Three admitted in manifest order, the fourth refused, then it stops.
  assert.deepEqual(first.results, [
    { key: "pastrami-on-rye", status: "queued" },
    { key: "black-and-white-cookie", status: "queued" },
    { key: "cheesecake", status: "queued" },
    { key: "croissant", status: "limited" },
  ]);
  assert(first.lines.at(-1)!.startsWith("Submitted 3 of 42."));

  // Same day replay: the queued keys are skipped, the allocation is spent,
  // nothing new is admitted and no job is duplicated.
  const second = await run();
  assert.equal(second.plan.submit.length, 39);
  assert.deepEqual(second.results, [{ key: "croissant", status: "limited" }]);

  // Next day: resumes where it stopped.
  db.reset();
  const third = await run();
  assert.deepEqual(third.results.map((r) => r.key), [
    "croissant",
    "sushi",
    "falafel",
    "pretzel",
  ]);
  const queued = [...db.state.values()].filter((f) => f.status === "queued");
  assert.equal(queued.length, 6);
  assert.equal(
    db.calls.filter((c) => c === "food_art_request_editorial").length,
    4 + 1 + 4,
  );
  // Skipped keys were never sent to admission.
  assert(!db.calls.includes("food_art_request"));
});

Deno.test("keys missing from the catalog or an odd state stop the run before submission", async () => {
  const db = project([{ key: "thai", catalog: false }], 3);
  await assert.rejects(
    seedFoodLibrary({
      target,
      serviceKey,
      apply: true,
      fetcher: db.fetcher,
      log: () => {},
    }),
    /Not in the catalog: thai\. Apply 20261213050000/,
  );
  assert.deepEqual(db.calls, ["food_library_state"]);

  await assert.rejects(
    seedFoodLibrary({
      target,
      serviceKey,
      apply: true,
      fetcher: () => Promise.resolve(Response.json({ foods: [] })),
      log: () => {},
    }),
    /Unexpected catalog state/,
  );
});
