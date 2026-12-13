import { createMapsHandler } from "./handler.ts";

Deno.serve(createMapsHandler({
  googleKey: Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "",
}));
