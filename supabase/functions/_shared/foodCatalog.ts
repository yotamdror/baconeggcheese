// Service-role operations are only for Edge Functions. Never forward caller
// headers to Supabase and never return upstream error bodies to the phone.
export type CatalogEntry = {
  key: string;
  label: string;
  search: string;
  artwork: string | null;
};
export type Service = ReturnType<typeof createService>;

export function createService(
  url: string,
  secret: string,
  fetcher: typeof fetch = fetch,
) {
  if (!url || !secret) {
    throw new Error("Missing Supabase service configuration");
  }
  const base = new URL(url).origin;
  async function send(path: string, init: RequestInit = {}, timeout = 8000) {
    const headers = new Headers(init.headers);
    headers.set("apikey", secret);
    headers.set("Authorization", "Bearer " + secret);
    const res = await fetcher(base + path, {
      ...init,
      headers,
      signal: AbortSignal.timeout(timeout),
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error("Supabase request failed");
    }
    return res;
  }
  return {
    base,
    async rpc<T>(
      name: string,
      params: Record<string, unknown> = {},
    ): Promise<T> {
      const res = await send("/rest/v1/rpc/" + name, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      });
      return res.json();
    },
    async lookup(key: string): Promise<CatalogEntry | null> {
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(key) || key.length > 64) return null;
      const res = await send(
        "/rest/v1/food_catalog?select=key,label,search,artwork&key=eq." + key,
      );
      const rows: CatalogEntry[] = await res.json();
      return rows[0] ?? null;
    },
    async reference(name: string) {
      const res = await send("/storage/v1/object/food-art-references/" + name);
      return new Uint8Array(await res.arrayBuffer());
    },
    async upload(path: string, bytes: Uint8Array) {
      const res = await send("/storage/v1/object/food-art/" + path, {
        method: "POST",
        body: new Uint8Array(bytes),
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "31536000",
          "x-upsert": "false",
        },
      });
      await res.body?.cancel();
    },
  };
}

export const serviceFromEnv = () =>
  createService(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );

export function lookupFood(key: string) {
  return serviceFromEnv().lookup(key);
}
