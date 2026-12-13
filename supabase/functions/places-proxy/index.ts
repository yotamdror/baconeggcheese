import { lookupFood } from "../_shared/foodCatalog.ts";
import { createPlacesHandler } from "./handler.ts";

Deno.serve(createPlacesHandler({
  lookupFood,
  googleKey: Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "",
  supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
  anonKey: Deno.env.get("SUPABASE_ANON_KEY") ?? "",
}));
