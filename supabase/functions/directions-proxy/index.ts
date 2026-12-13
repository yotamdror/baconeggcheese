import { googleBackend } from "../_shared/google.ts";
import { createDirectionsHandler } from "./handler.ts";

Deno.serve(createDirectionsHandler({
  googleKey: Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "",
  // Signs v2 route tokens for maps-proxy. Missing: routes without tokens.
  routeTokenSecret: Deno.env.get("ROUTE_TOKEN_SECRET") ?? "",
  ...googleBackend(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    Deno.env.get("GOOGLE_GUARD_FAIL_CLOSED") === "1",
  ),
}));
