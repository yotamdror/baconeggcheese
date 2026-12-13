import { type CatalogEntry, type Service } from "../_shared/foodCatalog.ts";
import type { UsageReport } from "../_shared/foodUsage.ts";
import { normalizeName, resolveFood, validKey } from "./resolve.ts";

interface Options {
  db: Service;
  salt: string;
  apiKey: string;
  model: string;
  resolve?: typeof resolveFood;
}

async function digest(secret: string, value: string) {
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    bytes.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const hash = await crypto.subtle.sign("HMAC", key, bytes.encode(value));
  return Array.from(
    new Uint8Array(hash),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

function error(status: number) {
  return Response.json({
    error: status === 429
      ? "Try again later"
      : status === 503
      ? "Catalog unavailable"
      : "Enter a food name",
  }, { status });
}

type Art = {
  status: "limited" | "fallback" | "processing" | "queued" | "ready";
  path: string | null;
};

async function response(db: Service, food: CatalogEntry, requester?: string) {
  const { key, label } = food;
  let art: Art = { status: "fallback", path: null };
  if (food.artwork) {
    art = { status: "ready", path: food.artwork };
  } else if (!["bec", "pizza", "bagel"].includes(key)) {
    try {
      art = requester
        ? await db.rpc<Art>("food_art_request", {
          p_key: key,
          p_requester: requester,
        })
        : await db.rpc<Art>("food_art_status", { p_key: key });
    } catch {
      // Drawing is optional. A validated food can still be searched.
      console.warn("Food artwork status unavailable");
    }
  }
  const imageURL = art.status === "ready" && art.path &&
      /^v\d+\/[a-z0-9-]+\/[a-z0-9-]+\.png$/.test(art.path)
    ? db.base + "/storage/v1/object/public/food-art/" + art.path
    : null;
  const artStatus = ["queued", "processing"].includes(art.status)
    ? art.status
    : imageURL
    ? "ready"
    : "fallback";
  return Response.json({ key, label, artStatus, imageURL });
}

export function createCatalogHandler(
  { db, salt, apiKey, model, resolve = resolveFood }: Options,
) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return error(405);
    if (Number(req.headers.get("content-length")) > 2048) return error(413);
    let input;
    try {
      const body = await req.text();
      if (body.length > 2048) return error(413);
      input = JSON.parse(body);
    } catch {
      return error(400);
    }
    if (
      !input || typeof input !== "object" || Object.keys(input).length !== 1
    ) return error(400);
    try {
      if ("key" in input) {
        if (!validKey(input.key)) return error(400);
        const food = await db.lookup(input.key);
        return food ? await response(db, food) : error(404);
      }
      const name = normalizeName(input.name);
      if (!name) return error(422);
      if (salt.length < 32) return error(503);
      const address =
        req.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
        req.headers.get("x-real-ip") || "unknown";
      const day = new Date().toISOString().slice(0, 10);
      const [requester, alias] = await Promise.all([
        digest(salt, "ip:" + day + ":" + address),
        digest(salt, "alias:" + name),
      ]);
      let food = await db.rpc<CatalogEntry | null>("food_by_name", {
        p_name: name,
        p_digest: alias,
      });
      if (!food) {
        if (!apiKey || !model) return error(503);
        if (
          !await db.rpc<boolean>("food_resolve_reserve", {
            p_requester: requester,
          })
        ) return error(429);
        const usage: UsageReport[] = [];
        let result;
        try {
          result = await resolve({
            name,
            apiKey,
            model,
            signal: AbortSignal.timeout(10000),
            onUsage: (report) => usage.push(report),
          });
        } finally {
          // Best effort and never retried. A lost record cannot fail the add.
          await Promise.all(usage.map((report) => db.recordUsage(report)));
        }
        if (!result) return error(422);
        food = await db.rpc<CatalogEntry>("food_register", {
          p_digest: alias,
          p_key: result.key,
          p_label: result.label,
          p_search: result.search,
        });
      }
      return await response(db, food, requester);
    } catch {
      return error(503);
    }
  };
}
