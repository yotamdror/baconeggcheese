// Run locally once after creating the Storage buckets. Keep the service key off iOS.
const files = ["dumplings-loose.png", "bagel.png", "bec.png", "pizza.png"];
const signature = [137, 80, 78, 71, 13, 10, 26, 10];

type Options = {
  url: string;
  serviceKey: string;
  fetcher?: typeof fetch;
  read?: (name: string) => Promise<Uint8Array>;
};

export async function seedFoodArt({
  url,
  serviceKey,
  fetcher = fetch,
  read = (name) =>
    Deno.readFile(new URL("../../Assets/" + name, import.meta.url)),
}: Options) {
  const base = new URL(url);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (
    !serviceKey || base.username || base.password || base.pathname !== "/" ||
    base.search || base.hash ||
    (base.protocol !== "https:" && !(local && base.protocol === "http:"))
  ) throw new Error("Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");

  // Verify all sources before the first write. The approved icon must match
  // one of the dimensions the app accepts.
  const images = await Promise.all(files.map(async (name) => {
    const bytes = await read(name);
    if (
      bytes.length < 33 || bytes.length > 6 * 1024 * 1024 ||
      !signature.every((b, i) => bytes[i] === b)
    ) throw new Error("Invalid PNG: " + name);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const size = view.getUint32(16);
    if (![1024, 1254].includes(size) || size !== view.getUint32(20)) {
      throw new Error("Unexpected dimensions: " + name);
    }
    return bytes;
  }));

  const headers = { apikey: serviceKey, Authorization: "Bearer " + serviceKey };
  async function upload(path: string, bytes: Uint8Array) {
    const endpoint = base.origin + "/storage/v1/object/" + path;
    const response = await fetcher(endpoint, {
      method: "POST",
      headers: { ...headers, "Content-Type": "image/png", "x-upsert": "false" },
      body: new Uint8Array(bytes),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    await response.body?.cancel();
    if (response.ok) return;
    // Supabase Storage returns 400 or 409 on duplicate objects. A repeated
    // run may reuse an identical file, but never replace a published drawing.
    if (response.status === 400 || response.status === 409) {
      const existing = await fetcher(endpoint, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      if (existing.ok) {
        const saved = new Uint8Array(await existing.arrayBuffer());
        if (
          saved.length === bytes.length && bytes.every((b, i) => b === saved[i])
        ) return;
        throw new Error("Existing object differs: " + path);
      }
      await existing.body?.cancel();
    }
    throw new Error(
      "Storage upload failed for " + path + " (" + response.status + ")",
    );
  }
  for (const [i, name] of files.entries()) {
    await upload("food-art-references/" + name, images[i]);
  }
  await upload("food-art/v1/dumplings/approved.png", images[0]);
}

if (import.meta.main) {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) {
    throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  }
  await seedFoodArt({ url, serviceKey });
  console.log(
    "Seeded four private references and the approved dumplings illustration.",
  );
}
