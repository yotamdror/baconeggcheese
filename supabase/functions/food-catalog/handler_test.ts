import assert from "node:assert/strict";
import { createService } from "../_shared/foodCatalog.ts";
import { createCatalogHandler } from "./handler.ts";

const origin = "https://local.invalid";
const config = { salt: "a".repeat(40), apiKey: "dummy", model: "test" };
const ramen = { key: "ramen", label: "Ramen", search: "ramen", artwork: null };
function req(payload: unknown) {
  return new Request(origin, {
    method: "POST",
    headers: { "x-real-ip": "192.0.2.1" },
    body: JSON.stringify(payload),
  });
}
function stub(call: (path: string, body: Record<string, string>) => unknown) {
  return createService(origin, "service", (url, init) => {
    const path = new URL(url.toString()).pathname.split("/").at(-1)!;
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer service",
    );
    const args = init?.body ? JSON.parse(String(init.body)) : {};
    return Promise.resolve(Response.json(call(path, args)));
  });
}

Deno.test("known names and approved artwork never need AI or paid reservations", async () => {
  const calls: string[] = [];
  const db = stub((path, args) => {
    calls.push(path);
    assert.equal(path, "food_by_name");
    return args.p_name === "bec"
      ? { key: "bec", label: "BEC", search: "bacon egg and cheese" }
      : {
        key: "dumplings",
        label: "Dumplings",
        search: "dumplings",
        artwork: "v1/dumplings/approved.png",
      };
  });
  const handler = createCatalogHandler({ ...config, db, apiKey: "" });
  const art = await (await handler(req({ name: " DumPLINGS " }))).json();
  assert.deepEqual(art, {
    key: "dumplings",
    label: "Dumplings",
    artStatus: "ready",
    imageURL: origin +
      "/storage/v1/object/public/food-art/v1/dumplings/approved.png",
  });
  assert.equal((await (await handler(req({ name: "BEC" }))).json()).key, "bec");
  assert.equal(calls.length, 2);
});

Deno.test("new food reserves before classification; status is read-only", async () => {
  const calls: string[] = [];
  const db = stub((path, args) => {
    calls.push(path);
    if (path === "food_by_name") return null;
    assert(!JSON.stringify(args).includes("192.0.2.1"));
    switch (path) {
      case "food_resolve_reserve":
        assert.match(args.p_requester, /^[a-f0-9]{64}$/);
        return true;
      case "food_register":
        assert.match(args.p_digest, /^[a-f0-9]{64}$/);
        assert.equal(args.p_key, "ramen");
        return ramen;
      case "food_art_request":
        return { status: "queued", path: null };
      case "food_catalog":
        return [ramen];
      case "food_art_status":
        return { status: "ready", path: "v3/ramen/9-4.png" };
    }
    throw new Error("unexpected call");
  });
  const handler = createCatalogHandler({
    ...config,
    db,
    resolve: ({ name }) => {
      assert.equal(name, "ramen noodles");
      calls.push("resolve");
      return Promise.resolve(ramen);
    },
  });
  const initial = await handler(req({ name: "ramen noodles" }));
  assert.deepEqual(await initial.json(), {
    key: "ramen",
    label: "Ramen",
    artStatus: "queued",
    imageURL: null,
  });
  const next = await handler(req({ key: "ramen" }));
  assert.equal(
    (await next.json()).imageURL,
    origin + "/storage/v1/object/public/food-art/v3/ramen/9-4.png",
  );
  assert.deepEqual(calls, [
    "food_by_name",
    "food_resolve_reserve",
    "resolve",
    "food_register",
    "food_art_request",
    "food_catalog",
    "food_art_status",
  ]);
});

Deno.test("invalid or over-budget requests cannot enqueue or call the classifier", async () => {
  let calls = 0;
  const db = stub((path) => {
    calls++;
    return path === "food_by_name" ? null : false;
  });
  const handle = createCatalogHandler({
    ...config,
    db,
    resolve: () => {
      throw new Error("should never run");
    },
  });
  assert.equal(
    (await handle(req({ name: "ramen", latitude: 40 }))).status,
    400,
  );
  assert.equal((await handle(req({ key: "../../" }))).status, 400);
  assert.equal((await handle(req({ name: "" }))).status, 422);
  assert.equal(calls, 0);
  assert.equal((await handle(req({ name: "pastry" }))).status, 429);
  assert.equal(calls, 2);
});

Deno.test("queue errors, bad paths and image limits preserve search", async () => {
  for (
    const state of [null, { status: "ready", path: "https://other.invalid" }, {
      status: "limited",
      path: null,
    }]
  ) {
    const db = stub((path) => {
      if (path === "food_by_name") return ramen;
      if (state === null) throw new Error("not available");
      return state;
    });
    const result = await createCatalogHandler({ ...config, db })(
      req({ name: "ramen" }),
    );
    assert.deepEqual(await result.json(), {
      key: "ramen",
      label: "Ramen",
      artStatus: "fallback",
      imageURL: null,
    });
  }
});

Deno.test("classifier usage is recorded without names or addresses; a meter failure cannot fail the add", async () => {
  for (const meterUp of [true, false]) {
    const calls: string[] = [];
    let recorded: Record<string, unknown> | undefined;
    const db = stub((path, args) => {
      calls.push(path);
      switch (path) {
        case "food_by_name":
          return null;
        case "food_resolve_reserve":
          return true;
        case "food_usage_record":
          if (!meterUp) throw new Error("meter down");
          recorded = args;
          return true;
        case "food_register":
          return ramen;
        case "food_art_request":
          return { status: "limited", path: null };
      }
      throw new Error("unexpected call");
    });
    let resolves = 0;
    const handler = createCatalogHandler({
      ...config,
      db,
      resolve: ({ onUsage }) => {
        resolves++;
        onUsage?.({
          operation: "classify",
          model: "test",
          promptVersion: 1,
          outcome: "ok",
          usage: {
            inputText: 400,
            inputImage: 0,
            inputUnsplit: 0,
            cachedInput: 0,
            outputText: 30,
            outputImage: 0,
            reasoning: 0,
          },
        });
        return Promise.resolve(ramen);
      },
    });
    const result = await handler(req({ name: "ramen noodles" }));
    assert.equal(result.status, 200);
    assert.equal((await result.json()).key, "ramen");
    assert.equal(resolves, 1);
    assert.deepEqual(calls, [
      "food_by_name",
      "food_resolve_reserve",
      "food_usage_record",
      "food_register",
      "food_art_request",
    ]);
    if (meterUp) {
      assert.deepEqual(recorded, {
        p_operation: "classify",
        p_model: "test",
        p_prompt_version: 1,
        p_outcome: "ok",
        p_input_text: 400,
        p_input_image: 0,
        p_input_unsplit: 0,
        p_cached_input: 0,
        p_output_text: 30,
        p_output_image: 0,
        p_reasoning: 0,
      });
      assert(!/ramen|192\.0\.2\.1/.test(JSON.stringify(recorded)));
    }
  }
});

Deno.test("a failed classification is still metered before the 503", async () => {
  const calls: string[] = [];
  const db = stub((path, args) => {
    calls.push(path);
    if (path === "food_by_name") return null;
    if (path === "food_resolve_reserve") return true;
    if (path === "food_usage_record") {
      assert.equal(args.p_outcome, "incomplete");
      return true;
    }
    throw new Error("unexpected call");
  });
  const handler = createCatalogHandler({
    ...config,
    db,
    resolve: ({ onUsage }) => {
      onUsage?.({
        operation: "classify",
        model: "test",
        promptVersion: 1,
        outcome: "incomplete",
        usage: null,
      });
      return Promise.reject(new Error("Food resolution unavailable"));
    },
  });
  assert.equal((await handler(req({ name: "ramen" }))).status, 503);
  assert.deepEqual(calls, [
    "food_by_name",
    "food_resolve_reserve",
    "food_usage_record",
  ]);
});

Deno.test("adding Thai with an editorial drawing needs no new client, classifier or generation", async () => {
  // The catalog row as migration 20261213050000 adds it, plus a reviewed
  // override set in staging through the existing artwork field.
  const thai = {
    key: "thai",
    label: "Thai",
    search: "Thai restaurant",
    artwork: "v1/thai/approved.png",
    art_subject: "pad thai",
  };
  for (const name of ["Thai", "thai food", " THAI "]) {
    const calls: string[] = [];
    const db = stub((path, args) => {
      calls.push(path);
      assert.equal(path, "food_by_name");
      assert.equal(args.p_name, name.trim().toLowerCase());
      return thai;
    });
    let classifications = 0;
    const handler = createCatalogHandler({
      ...config,
      db,
      resolve: () => {
        classifications++;
        return Promise.resolve(null);
      },
    });
    const response = await handler(req({ name }));
    assert.equal(response.status, 200);
    // The unchanged v1 page shape: the phone saves key and label, searches by
    // key through places-proxy and loads the image URL.
    assert.deepEqual(await response.json(), {
      key: "thai",
      label: "Thai",
      artStatus: "ready",
      imageURL: origin +
        "/storage/v1/object/public/food-art/v1/thai/approved.png",
    });
    assert.equal(classifications, 0);
    // One catalog read. No food_art_request, so no queue or generation work;
    // the subject and search term never leave the server.
    assert.deepEqual(calls, ["food_by_name"]);
  }
  // A second phone polling by key reads the same drawing, still read-only.
  const calls: string[] = [];
  const db = stub((path) => {
    calls.push(path);
    return path === "food_catalog" ? [thai] : null;
  });
  const page = await createCatalogHandler({ ...config, db })(
    req({ key: "thai" }),
  );
  assert.equal((await page.json()).artStatus, "ready");
  assert.deepEqual(calls, ["food_catalog"]);
});
