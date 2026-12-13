import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { PNG } from "npm:pngjs@7.0.0";
import type { UsageReport } from "../_shared/foodUsage.ts";
import { generateArtwork, NonRetryableError } from "./art.ts";

// Synthetic PNG fixtures exercise the parser and alpha thresholds offline.
function square(size: number, inset: number, withBorderPixel = false) {
  const data = Buffer.alloc(size * size * 4);
  for (let y = inset; y < size - inset; y++) {
    data.fill(255, (y * size + inset) * 4, (y * size + size - inset) * 4);
  }
  if (withBorderPixel) data[3] = 255;
  return PNG.sync.write({ data, width: size, height: size }) as Buffer;
}

const png = square(1024, 105);
const encoded = png.toString("base64");
const opts = {
  dish: "chopped cheese",
  prompt: "Sketch bold splotches of color",
  promptVersion: 3,
  references: [2, 3, 4, 5].map((inset) => square(20, inset)),
  apiKey: "test-secret",
  imageModel: "image-test",
  reviewModel: "review-test",
  signal: new AbortController().signal,
};
const approval = {
  correct_food: true,
  same_style: true,
  clean_composition: true,
  safe: true,
};
const message = (result: unknown) => ({
  status: "completed",
  output: [{
    type: "message",
    content: [{ type: "output_text", text: JSON.stringify(result) }],
  }],
});
const artwork = (image = encoded, usage?: unknown) =>
  Response.json({ data: [{ b64_json: image }], usage });
const editUsage = {
  input_tokens: 1300,
  input_tokens_details: { text_tokens: 240, image_tokens: 1060 },
  output_tokens: 439,
  total_tokens: 1739,
};
const reviewUsage = {
  input_tokens: 610,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 48,
  output_tokens_details: { reasoning_tokens: 16 },
  total_tokens: 658,
};
const tokens = (fields: Partial<NonNullable<UsageReport["usage"]>>) => ({
  inputText: 0,
  inputImage: 0,
  inputUnsplit: 0,
  cachedInput: 0,
  outputText: 0,
  outputImage: 0,
  reasoning: 0,
  ...fields,
});

Deno.test("one transparent image, four ordered references and a strict review", async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.method, "POST");
    assert.equal(init.signal, opts.signal);
    assert.equal(
      new Headers(init.headers).get("authorization"),
      "Bearer test-secret",
    );
    if (calls.length === 1) {
      const form = init.body;
      assert(form instanceof FormData);
      assert.equal(form.get("model"), opts.imageModel);
      assert.equal(form.get("background"), "transparent");
      assert.equal(form.get("n"), "1");
      assert.equal(form.get("size"), "1024x1024");
      assert.equal(form.get("output_format"), "png");
      assert.equal(form.get("moderation"), "auto");
      assert.match(String(form.get("prompt")), /chopped cheese/);
      assert.match(String(form.get("prompt")), /bold splotches/);
      const files = form.getAll("image[]");
      assert.equal(files.length, 4);
      for (const [i, file] of files.entries()) {
        assert(file instanceof File);
        assert.deepEqual(
          Buffer.from(await file.arrayBuffer()),
          opts.references[i],
        );
      }
      return artwork();
    }
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, opts.reviewModel);
    assert.equal(body.store, false);
    assert.equal(body.text.format.strict, true);
    assert.equal(body.text.format.schema.additionalProperties, false);
    const images = body.input[0].content.slice(1);
    assert.equal(
      images[0].image_url,
      "data:image/png;base64," + opts.references[0].toString("base64"),
    );
    assert.equal(images[1].image_url, "data:image/png;base64," + encoded);
    return Response.json(message(approval));
  };
  const result = await generateArtwork({ ...opts, fetcher });
  assert.deepEqual(result, png);
  assert.deepEqual(calls, [
    "https://api.openai.com/v1/images/edits",
    "https://api.openai.com/v1/responses",
  ]);
});

Deno.test("bad configuration and cancelled jobs never request an image", async () => {
  let calls = 0;
  const fetcher: typeof fetch = () => {
    calls++;
    return Promise.resolve(artwork());
  };
  for (
    const config of [{ references: [] }, { apiKey: "" }, {
      dish: "user@example.com",
    }]
  ) {
    await assert.rejects(
      generateArtwork({ ...opts, ...config, fetcher }),
      NonRetryableError,
    );
  }
  await assert.rejects(
    generateArtwork({ ...opts, signal: AbortSignal.abort(), fetcher }),
  );
  assert.equal(calls, 0);
});

Deno.test("a cancelled job cannot start a review or release an approved image", async () => {
  for (const cancelAfter of [1, 2]) {
    const controller = new AbortController();
    let calls = 0;
    const fetcher: typeof fetch = () => {
      calls++;
      if (calls === cancelAfter) controller.abort();
      return Promise.resolve(
        calls === 1 ? artwork() : Response.json(message(approval)),
      );
    };
    await assert.rejects(
      generateArtwork({ ...opts, signal: controller.signal, fetcher }),
    );
    assert.equal(calls, cancelAfter);
  }
});

Deno.test("invalid, opaque, cropped, tiny, empty and corrupt PNGs skip the review call", async () => {
  const corrupt = Buffer.from(png);
  corrupt[29] ^= 1;
  for (
    const candidate of [
      Buffer.from("not a PNG"),
      square(48, 1),
      square(1024, 0),
      square(1024, 48, true),
      square(1024, 490),
      square(1024, 512),
      corrupt,
    ]
  ) {
    let calls = 0;
    const fetcher: typeof fetch = () => {
      calls++;
      return Promise.resolve(artwork(candidate.toString("base64")));
    };
    await assert.rejects(generateArtwork({ ...opts, fetcher }));
    assert.equal(calls, 1);
  }
});

Deno.test("a refusal, missing check, partial response or failed check cannot publish", async () => {
  for (
    const verdict of [
      {
        status: "completed",
        output: [{ type: "message", content: [{ type: "refusal" }] }],
      },
      { ...message(approval), status: "incomplete" },
      message({ safe: true }),
      message({ ...approval, same_style: "true" }),
      ...Object.keys(approval).map((key) =>
        message({ ...approval, [key]: false })
      ),
    ]
  ) {
    const fetcher: typeof fetch = (url) =>
      Promise.resolve(
        String(url).endsWith("/edits") ? artwork() : Response.json(verdict),
      );
    await assert.rejects(generateArtwork({ ...opts, fetcher }));
  }
});

Deno.test("errors contain no provider body or key and only transient failures retry", async () => {
  for (const status of [400, 401, 429, 503]) {
    let calls = 0;
    const fetcher: typeof fetch = () => {
      calls++;
      return Promise.resolve(
        new Response("secret provider diagnostics", { status }),
      );
    };
    await assert.rejects(generateArtwork({ ...opts, fetcher }), (e: Error) => {
      assert.doesNotMatch(e.message, /secret/);
      assert.equal(
        e instanceof NonRetryableError,
        status === 400 || status === 401,
      );
      return true;
    });
    assert.equal(calls, 1);
  }
});

Deno.test("edit and review usage are metered separately before any validation", async () => {
  const reports: UsageReport[] = [];
  const fetcher: typeof fetch = (url) =>
    Promise.resolve(
      String(url).endsWith("/edits")
        ? artwork(encoded, editUsage)
        : Response.json({ ...message(approval), usage: reviewUsage }),
    );
  await generateArtwork({
    ...opts,
    fetcher,
    onUsage: (report) => reports.push(report),
  });
  assert.deepEqual(reports, [{
    operation: "edit",
    model: "image-test",
    promptVersion: 3,
    outcome: "ok",
    usage: tokens({ inputText: 240, inputImage: 1060, outputImage: 439 }),
  }, {
    operation: "review",
    model: "review-test",
    promptVersion: 3,
    outcome: "ok",
    usage: tokens({ inputUnsplit: 610, outputText: 48, reasoning: 16 }),
  }]);
  // Aggregate only: no food name, prompt, image or key in any report.
  const serialized = JSON.stringify(reports);
  for (
    const secret of [
      "chopped",
      "splotches",
      encoded.slice(0, 40),
      "test-secret",
    ]
  ) {
    assert(!serialized.includes(secret));
  }
});

Deno.test("a malformed PNG still records the paid edit and never reaches review", async () => {
  const reports: UsageReport[] = [];
  let calls = 0;
  const fetcher: typeof fetch = () => {
    calls++;
    return Promise.resolve(
      artwork(Buffer.from("not a PNG").toString("base64"), editUsage),
    );
  };
  await assert.rejects(
    generateArtwork({ ...opts, fetcher, onUsage: (r) => reports.push(r) }),
  );
  assert.equal(calls, 1);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].outcome, "invalid");
  assert.equal(reports[0].usage?.outputImage, 439);
});

Deno.test("a review rejection is metered with its usage and nothing publishes", async () => {
  for (
    const [verdict, outcome] of [
      [message({ ...approval, same_style: false }), "rejected"],
      [message({ ...approval, safe: false }), "rejected"],
      [{ ...message(approval), status: "incomplete" }, "incomplete"],
      [{
        status: "completed",
        output: [{ type: "message", content: [{ type: "refusal" }] }],
      }, "rejected"],
      [{ status: "completed", output: [] }, "invalid"],
    ] as const
  ) {
    const reports: UsageReport[] = [];
    const fetcher: typeof fetch = (url) =>
      Promise.resolve(
        String(url).endsWith("/edits")
          ? artwork(encoded, editUsage)
          : Response.json({ ...verdict, usage: reviewUsage }),
      );
    await assert.rejects(
      generateArtwork({ ...opts, fetcher, onUsage: (r) => reports.push(r) }),
    );
    assert.deepEqual(reports.map((r) => [r.operation, r.outcome]), [
      ["edit", "ok"],
      ["review", outcome],
    ]);
    assert.equal(reports[1].usage?.inputUnsplit, 610);
  }
});

Deno.test("missing usage and network failures count as unknown charges", async () => {
  const reports: UsageReport[] = [];
  const fetcher: typeof fetch = (url) =>
    String(url).endsWith("/edits")
      ? Promise.resolve(artwork(encoded, { input_tokens: "many" }))
      : Promise.reject(new TypeError("connection reset"));
  await assert.rejects(
    generateArtwork({ ...opts, fetcher, onUsage: (r) => reports.push(r) }),
    (e: Error) => !(e instanceof NonRetryableError),
  );
  assert.deepEqual(reports.map((r) => [r.operation, r.outcome, r.usage]), [
    ["edit", "ok", null],
    ["review", "transient", null],
  ]);
});

Deno.test("terminal and transient provider codes; bodies never leak", async () => {
  const body = (code: string) =>
    JSON.stringify({
      error: {
        code,
        message: "secret provider diagnostics for chopped cheese",
      },
    });
  for (
    const [status, payload, terminal] of [
      [400, body("moderation_blocked"), true],
      [400, body("unsupported_value"), true],
      [401, body("invalid_api_key"), true],
      [403, "secret provider diagnostics", true],
      [429, body("insufficient_quota"), true],
      [429, body("rate_limit_exceeded"), false],
      [429, "secret provider diagnostics", false],
      [429, body("secret_code_from_provider"), false],
      [408, "", false],
      [500, body("insufficient_quota"), false],
      [503, "secret provider diagnostics", false],
    ] as const
  ) {
    const reports: UsageReport[] = [];
    let calls = 0;
    const fetcher: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response(payload, { status }));
    };
    await assert.rejects(
      generateArtwork({ ...opts, fetcher, onUsage: (r) => reports.push(r) }),
      (e: Error) => {
        assert.doesNotMatch(e.message, /secret|chopped/);
        assert.equal(e instanceof NonRetryableError, terminal, `${status}`);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.deepEqual(reports.map((r) => [r.outcome, r.usage]), [
      [terminal ? "terminal" : "transient", null],
    ]);
  }
  const quota = () =>
    Promise.resolve(new Response(body("insufficient_quota"), { status: 429 }));
  await assert.rejects(
    generateArtwork({ ...opts, fetcher: quota }),
    /images\/edits \(429 insufficient_quota\)/,
  );
});

Deno.test("a failing meter callback cannot change the result or add a call", async () => {
  let calls = 0;
  const fetcher: typeof fetch = (url) => {
    calls++;
    return Promise.resolve(
      String(url).endsWith("/edits")
        ? artwork(encoded, editUsage)
        : Response.json(message(approval)),
    );
  };
  const result = await generateArtwork({
    ...opts,
    fetcher,
    onUsage: () => {
      throw new Error("meter down");
    },
  });
  assert.deepEqual(result, png);
  assert.equal(calls, 2);
});
