import assert from "node:assert/strict";
import { createService } from "../_shared/foodCatalog.ts";
import { NonRetryableError } from "./art.ts";
import { createWorker } from "./handler.ts";

const secret = "d".repeat(42);
const job = {
  key: "hot-dog",
  version: 2,
  prompt: "rough sketch",
  lease: crypto.randomUUID(),
  attempt: 1,
};
const config = {
  secret,
  apiKey: "dummy",
  reviewModel: "test",
  imageModel: "test",
};
function request(token = secret) {
  return new Request("https://demo.invalid", {
    method: "POST",
    headers: { "x-food-worker-secret": token },
    body: '{"key":"ignore-user-data"}',
  });
}
function fixture(claim: typeof job | null = job, finish = true) {
  const calls: string[] = [];
  let params: unknown;
  const db = createService(
    "https://storage.invalid",
    "service",
    (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path.endsWith("food_art_claim")) {
        return Promise.resolve(
          Response.json(claim),
        );
      }
      if (path.endsWith("food_art_finish")) {
        params = JSON.parse(String(init?.body));
        return Promise.resolve(Response.json(finish));
      }
      if (path.includes("food-art-references")) {
        return Promise.resolve(
          new Response("reference"),
        );
      }
      if (path.startsWith("/storage/v1/object/food-art/")) {
        assert.equal(new Headers(init?.headers).get("x-upsert"), "false");
        return Promise.resolve(Response.json({}));
      }
      throw new Error("Unexpected call");
    },
  );
  return { calls, db, params: () => params };
}

Deno.test("worker rejects missing credentials before claiming jobs and idles without calling AI", async () => {
  const { calls, db } = fixture(null);
  const handle = createWorker({ ...config, db });
  assert.equal((await handle(request("x".repeat(42)))).status, 403);
  assert.equal(
    (await createWorker({ ...config, db, secret: "" })(request(""))).status,
    403,
  );
  assert.equal(
    (await createWorker({ ...config, db, imageModel: "" })(request())).status,
    503,
  );
  assert.deepEqual(calls, []);
  assert.equal((await handle(request())).status, 204);
  assert.deepEqual(calls, ["/rest/v1/rpc/food_art_claim"]);
});

Deno.test("worker uses the database prompt, four references and an immutable lease path", async () => {
  const { db, calls, params } = fixture();
  const handle = createWorker({
    ...config,
    db,
    generate: (opts) => {
      assert.equal(opts.dish, "hot dog");
      assert.equal(opts.references.length, 4);
      assert.equal(opts.prompt, job.prompt);
      return Promise.resolve(Uint8Array.of(1));
    },
  });
  const result = await handle(request());
  assert.deepEqual(await result.json(), { status: "ready" });
  const path = "v2/hot-dog/" + job.lease + ".png";
  assert.deepEqual(params(), {
    p_key: job.key,
    p_lease: job.lease,
    p_retry: false,
    p_path: path,
  });
  assert.deepEqual(calls.slice(1, 5).map((p) => p.split("/").at(-1)), [
    "dumplings-loose.png",
    "bagel.png",
    "bec.png",
    "pizza.png",
  ]);
  assert.equal(calls[5], "/storage/v1/object/food-art/" + path);
  assert.equal(calls.length, 7);
});

Deno.test("failed reviews never publish; retry is bounded by database and errors stay private", async () => {
  for (
    const err of [new Error("secret test"), new NonRetryableError("rejected")]
  ) {
    const { db, calls, params } = fixture();
    const handle = createWorker({
      ...config,
      db,
      generate: () => Promise.reject(err),
    });
    const result = await handle(request());
    const retry = !(err instanceof NonRetryableError);
    assert.deepEqual(await result.json(), {
      status: retry ? "retry" : "fallback",
    });
    assert.deepEqual(params(), {
      p_key: job.key,
      p_lease: job.lease,
      p_path: null,
      p_retry: retry,
    });
    assert.equal(calls.length, 6);
  }
});

Deno.test("expired lease cannot mark the result ready", async () => {
  const { db } = fixture(job, false);
  const handle = createWorker({
    ...config,
    db,
    generate: () => Promise.resolve(Uint8Array.of(1)),
  });
  assert.equal((await handle(request())).status, 409);
});
