import { googleBackend } from "../_shared/google.ts";
import { createGeocodeHandler } from "./handler.ts";

Deno.serve(createGeocodeHandler({
  googleKey: Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "",
  ...googleBackend(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    Deno.env.get("GOOGLE_GUARD_FAIL_CLOSED") === "1",
  ),
}));
