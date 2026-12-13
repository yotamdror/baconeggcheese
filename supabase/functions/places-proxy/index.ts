import { lookupFood } from "../_shared/foodCatalog.ts";
import { googleBackend } from "../_shared/google.ts";
import { createPlacesHandler } from "./handler.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

Deno.serve(createPlacesHandler({
  lookupFood,
  googleKey: Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "",
  supabaseUrl,
  usageKey: serviceKey,
  ...googleBackend(
    supabaseUrl,
    serviceKey,
    Deno.env.get("GOOGLE_GUARD_FAIL_CLOSED") === "1",
  ),
}));
