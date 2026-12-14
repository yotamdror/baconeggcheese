import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { PNG } from "npm:pngjs@7.0.0";
import {
  artworkPath,
  artworkSql,
  publishApprovedArt,
} from "./publish-approved-art.ts";

const origin = "https://project.test";
const serviceKey = "test-key";

// A size x size RGBA PNG with an opaque square in the middle. `edge` paints one
// opaque pixel on the border; `rgb` drops the alpha channel.
function drawing(
  { size = 1024, fill = 0.5, edge = false, rgb = false } = {},
): Uint8Array {
  const png = new PNG({
    width: size,
    height: size,
    colorType: rgb ? 2 : 6,
    inputHasAlpha: true,
  });
  const lo = Math.floor(size * (1 - fill) / 2), hi = size - lo;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const on = x >= lo && x < hi && y >= lo && y < hi;
      png.data[i] = 120;
      png.data[i + 1] = 70;
      png.data[i + 2] = 30;
      png.data[i + 3] = on ? 255 : 0;
    }
  }
  if (edge) png.data[3] = 255;
  return new Uint8Array(
    PNG.sync.write(png, { colorType: rgb ? 2 : 6, inputHasAlpha: true }),
  );
}

function files(map: Record<string, Uint8Array>) {
  return {
    list: () => Promise.resolve(Object.keys(map).sort()),
    read: (path: string) => Promise.resolve(map[path.split("/").pop()!]),
  };
}

function fakeProject(catalog: Record<string, string | null>) {
  const objects = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const handle = (input: RequestInfo | URL, init?: RequestInit): Response => {
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer test-key");
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    if (url.pathname === "/rest/v1/food_catalog" && method === "GET") {
      const keys = url.searchParams.get("key")!.slice(4, -1).split(",");
      return Response.json(
        keys.filter((k) => k in catalog).map((k) => ({
          key: k,
          artwork: catalog[k],
        })),
      );
    }
    if (url.pathname === "/rest/v1/food_catalog" && method !== "GET") {
      // Like production: the service role may only read the catalog.
      return new Response("permission denied", { status: 403 });
    }
    const prefix = "/storage/v1/object/food-art/";
    if (url.pathname.startsWith(prefix)) {
      const path = url.pathname.slice(prefix.length);
      if (method === "POST") {
        assert.equal(headers.get("x-upsert"), "false");
        if (objects.has(path)) return new Response("exists", { status: 409 });
        objects.set(path, new Uint8Array(init!.body as Uint8Array));
        return new Response("{}");
      }
      const body = objects.get(path);
      return body
        ? new Response(new Uint8Array(body))
        : new Response("", { status: 404 });
    }
    throw new Error("unexpected request " + url);
  };
  const fetcher: typeof fetch = (input, init) =>
    Promise.resolve().then(() => handle(input, init));
  return { fetcher, objects, catalog, calls };
}

const quiet = () => {};

Deno.test("offline dry run checks files against the published-artwork rules", async () => {
  const { decisions, uploaded, sql } = await publishApprovedArt({
    ...files({
      "ramen.png": drawing(),
      "taco.png": drawing({ size: 1254 }),
      "sushi.png": drawing({ edge: true }),
      "burger.png": drawing({ rgb: true }),
      "pho.png": drawing({ size: 512 }),
      "hot-dog.png": drawing({ fill: 0.1 }),
      "not-a-food.png": drawing(),
      "Ramen Final.png": drawing(),
    }),
    log: quiet,
  });
  const by = Object.fromEntries(decisions.map((d) => [d.key, d]));
  assert.equal(by["ramen"].action, "publish");
  assert.equal(by["taco"].action, "publish");
  assert.equal(by["sushi"].reason, "Cropped artwork");
  assert.equal(by["burger"].reason, "Invalid artwork dimensions or format");
  assert.equal(by["pho"].reason, "Invalid artwork dimensions or format");
  assert.equal(by["hot-dog"].reason, "Empty artwork or missing transparency");
  assert.match(by["not-a-food"].reason!, /not a catalog key/);
  assert.match(by["Ramen Final"].reason!, /not a catalog key/);
  assert.deepEqual(uploaded, []);
  assert.equal(sql, null);
});

Deno.test("--apply needs an explicit target and a service key", async () => {
  await assert.rejects(
    publishApprovedArt({ apply: true, ...files({}), log: quiet }),
    /explicit --target/,
  );
  await assert.rejects(
    publishApprovedArt({ target: origin, ...files({}), log: quiet }),
    /SUPABASE_SERVICE_ROLE_KEY/,
  );
  await assert.rejects(
    publishApprovedArt({
      target: origin + "/rest",
      serviceKey,
      ...files({}),
      log: quiet,
    }),
    /project origin/,
  );
});

Deno.test("a target dry run reads the catalog and writes nothing", async () => {
  const project = fakeProject({
    ramen: null,
    dumplings: "v1/dumplings/approved.png",
  });
  const { decisions } = await publishApprovedArt({
    target: origin,
    serviceKey,
    fetcher: project.fetcher,
    ...files({ "ramen.png": drawing(), "dumplings.png": drawing() }),
    log: quiet,
  });
  assert.deepEqual(project.calls, ["GET /rest/v1/food_catalog"]);
  assert.equal(decisions.find((d) => d.key === "ramen")!.action, "publish");
  assert.match(
    decisions.find((d) => d.key === "dumplings")!.reason!,
    /already has artwork/,
  );
});

Deno.test("apply only uploads, without upsert, and hands the catalog update to an operator", async () => {
  const project = fakeProject({ ramen: null, taco: null });
  const ramen = drawing();
  const { uploaded, sql } = await publishApprovedArt({
    target: origin,
    serviceKey,
    apply: true,
    fetcher: project.fetcher,
    ...files({ "ramen.png": ramen, "taco.png": drawing({ size: 1254 }) }),
    log: quiet,
  });
  assert.deepEqual(uploaded, ["ramen", "taco"]);
  // The script never writes the catalog itself.
  assert.ok(project.calls.every((c) => !c.startsWith("PATCH")));
  assert.equal(project.catalog.ramen, null);
  assert.equal(sql, artworkSql(["ramen", "taco"]));
  assert.match(sql!, /\('ramen', 'v1\/ramen\/approved\.png'\)/);
  assert.match(sql!, /\('taco', 'v1\/taco\/approved\.png'\)/);
  assert.match(sql!, /c\.artwork is null/);
  assert.match(sql!, /if changed <> 2 then/);
  assert.equal(artworkPath("taco"), "v1/taco/approved.png");
  assert.deepEqual(
    Buffer.from(project.objects.get("v1/ramen/approved.png")!),
    Buffer.from(ramen),
  );
});

Deno.test("a rerun reuses an identical object but never replaces a different one", async () => {
  const ramen = drawing();
  const first = fakeProject({ ramen: null });
  first.objects.set("v1/ramen/approved.png", ramen);
  const { uploaded } = await publishApprovedArt({
    target: origin,
    serviceKey,
    apply: true,
    fetcher: first.fetcher,
    ...files({ "ramen.png": ramen }),
    log: quiet,
  });
  assert.deepEqual(uploaded, ["ramen"]);

  const second = fakeProject({ ramen: null });
  second.objects.set("v1/ramen/approved.png", drawing({ fill: 0.6 }));
  await assert.rejects(
    publishApprovedArt({
      target: origin,
      serviceKey,
      apply: true,
      fetcher: second.fetcher,
      ...files({ "ramen.png": ramen }),
      log: quiet,
    }),
    /different object already exists/,
  );
  assert.equal(second.catalog.ramen, null);
});

Deno.test("the catalog SQL only accepts catalog-shaped keys", () => {
  assert.throws(() => artworkSql([]), /Invalid keys/);
  assert.throws(() => artworkSql(["ramen'; drop table x; --"]), /Invalid keys/);
  assert.throws(() => artworkSql(["Ramen"]), /Invalid keys/);
});
