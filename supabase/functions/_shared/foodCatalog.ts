import type { UsageReport } from "./foodUsage.ts";

// Service-role operations are only for Edge Functions. Never forward caller
// headers to Supabase and never return upstream error bodies to the phone.
export type CatalogEntry = {
  key: string;
  label: string;
  search: string;
  artwork: string | null;
  // Server-only drawing subject. Never returned to the phone.
  art_subject?: string | null;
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
    /**
     * Adds one provider call to the aggregate meter. Accounting is best
     * effort: it never throws, never retries and never blocks a job for long.
     */
    async recordUsage(report: UsageReport): Promise<boolean> {
      const usage = report.usage;
      try {
        const res = await send("/rest/v1/rpc/food_usage_record", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            p_operation: report.operation,
            p_model: report.model,
            p_prompt_version: report.promptVersion,
            p_outcome: report.outcome,
            p_input_text: usage?.inputText ?? null,
            p_input_image: usage?.inputImage ?? null,
            p_input_unsplit: usage?.inputUnsplit ?? null,
            p_cached_input: usage?.cachedInput ?? null,
            p_output_text: usage?.outputText ?? null,
            p_output_image: usage?.outputImage ?? null,
            p_reasoning: usage?.reasoning ?? null,
          }),
        }, 3000);
        await res.body?.cancel();
        return true;
      } catch {
        console.warn("Usage meter unavailable");
        return false;
      }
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
