import { createGeocodeHandler } from "./handler.ts";

Deno.serve(createGeocodeHandler({
  googleKey: Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "",
}));
