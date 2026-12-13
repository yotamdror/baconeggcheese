import { serviceFromEnv } from "../_shared/foodCatalog.ts";
import { checkRateLimit } from "../_shared/rateLimit.ts";
import { createCatalogHandler } from "./handler.ts";

const handle = createCatalogHandler({
  db: serviceFromEnv(),
  salt: Deno.env.get("FOOD_HASH_SECRET") ?? "",
  apiKey: Deno.env.get("OPENAI_API_KEY") ?? "",
  model: Deno.env.get("FOOD_TEXT_MODEL") ?? "",
});

Deno.serve((req) =>
  checkRateLimit(req, 60)
    ? handle(req)
    : Response.json({ error: "Try again later" }, { status: 429 })
);
