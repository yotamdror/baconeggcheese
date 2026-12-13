import { createDirectionsHandler } from "./handler.ts";

Deno.serve(createDirectionsHandler({
  googleKey: Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "",
}));
