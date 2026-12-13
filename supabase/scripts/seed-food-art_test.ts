import assert from "node:assert/strict";
import { seedFoodArt } from "./seed-food-art.ts";

const url = "https://storage.test";
const serviceKey = "test-key";
const read = (name: string) => {
  const header = new Uint8Array(33);
  header.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const size = name === "dumplings-loose.png" ? 1254 : 1024;
  new DataView(header.buffer).setUint32(16, size);
  new DataView(header.buffer).setUint32(20, size);
  return Promise.resolve(header);
};

Deno.test("references stay private, approved dumplings are reusable, reruns cannot overwrite", async () => {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  let checks = 0;
  const fetcher: typeof fetch = (input, init) => {
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer test-key");
    assert.equal(headers.get("apikey"), serviceKey);
    const path = String(input).slice((url + "/storage/v1/object/").length);
    if (init?.method === "POST") {
      assert.equal(headers.get("x-upsert"), "false");
      assert.equal(headers.get("Content-Type"), "image/png");
      assert(init.body instanceof Uint8Array);
      if (objects.has(path)) {
        return Promise.resolve(new Response(null, { status: 409 }));
      }
      objects.set(path, new Uint8Array(init.body));
      return Promise.resolve(Response.json({}));
    }
    checks++;
    return Promise.resolve(new Response(objects.get(path)));
  };
  const run = () => seedFoodArt({ url, serviceKey, read, fetcher });
  await run();
  assert.deepEqual([...objects.keys()], [
    "food-art-references/dumplings-loose.png",
    "food-art-references/bagel.png",
    "food-art-references/bec.png",
    "food-art-references/pizza.png",
    "food-art/v1/dumplings/approved.png",
  ]);
  assert.deepEqual(
    objects.get("food-art/v1/dumplings/approved.png"),
    await read("dumplings-loose.png"),
  );
  await run();
  assert.equal(checks, 5);
  objects.set("food-art/v1/dumplings/approved.png", new Uint8Array(1));
  await assert.rejects(run, /Existing object differs/);
});

Deno.test("bad source or insecure remote prevents all uploads", async () => {
  let writes = 0;
  const fetcher = () => {
    writes++;
    return Promise.resolve(new Response());
  };
  await assert.rejects(
    seedFoodArt({
      url,
      serviceKey,
      fetcher,
      read: (name) =>
        name === "pizza.png" ? Promise.resolve(new Uint8Array()) : read(name),
    }),
    /Invalid PNG/,
  );
  await assert.rejects(
    seedFoodArt({
      url: "http://storage.test",
      serviceKey,
      fetcher,
      read,
    }),
    /Check SUPABASE_URL/,
  );
  assert.equal(writes, 0);
});
