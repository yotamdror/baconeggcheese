import { serviceFromEnv } from "../_shared/foodCatalog.ts";
import { createWorker } from "./handler.ts";

Deno.serve(createWorker({
  db: serviceFromEnv(),
  secret: Deno.env.get("FOOD_WORKER_SECRET") ?? "",
  apiKey: Deno.env.get("OPENAI_API_KEY") ?? "",
  imageModel: Deno.env.get("FOOD_IMAGE_MODEL") ?? "",
  reviewModel: Deno.env.get("FOOD_TEXT_MODEL") ?? "",
}));
