// Publish owner-approved drawings (for example from Codex) as editorial
// artwork. Server-only: run from a trusted shell and keep the service key off
// iOS. Dry run by default; nothing is written without --target and --apply.
//
//   deno run --allow-read=art-drafts supabase/scripts/publish-approved-art.ts
//     Offline: checks every art-drafts/approved/<key>.png against the
//     published-artwork rules and the library's keys.
//   deno run --allow-read=art-drafts --allow-env=SUPABASE_SERVICE_ROLE_KEY \
//     --allow-net supabase/scripts/publish-approved-art.ts \
//     --target https://<ref>.supabase.co
//     Also reads the project's catalog: skips foods that already have artwork.
//   ... --target https://<ref>.supabase.co --apply
//     Uploads each file to food-art/v1/<key>/approved.png (never replacing a
//     different object), then prints one atomic SQL statement that sets
//     food_catalog.artwork for those keys where it is still empty. The
//     service role cannot write the catalog, so an operator reviews and runs
//     that SQL as the database owner.
//
// A file that fails a check is reported and skipped; it never blocks the rest.
import manifestJson from "./food-library.json" with { type: "json" };
import { checkArtworkPng } from "../functions/food-art-worker/art.ts";

export type Decision = {
  key: string;
  file: string;
  action: "publish" | "skip";
  reason?: string;
};

type Options = {
  dir?: string;
  target?: string;
  apply?: boolean;
  serviceKey?: string;
  keys?: readonly string[];
  fetcher?: typeof fetch;
  list?: (dir: string) => Promise<string[]>;
  read?: (path: string) => Promise<Uint8Array>;
  log?: (line: string) => void;
};

const KEY = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// Editorial overrides may be 1024² or 1254² (supabase/FOOD_ART.md).
const SIZES = [1024, 1254] as const;
const libraryKeys = (manifestJson as { keys: string[] }).keys;

export function artworkPath(key: string) {
  return `v1/${key}/approved.png`;
}

function checkTarget(target: string) {
  const base = new URL(target);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (
    base.username || base.password || base.pathname !== "/" || base.search ||
    base.hash ||
    (base.protocol !== "https:" && !(local && base.protocol === "http:"))
  ) {
    throw new Error(
      "--target must be a project origin like https://<ref>.supabase.co",
    );
  }
  return base.origin;
}

async function listPngs(dir: string) {
  const names: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && entry.name.endsWith(".png")) names.push(entry.name);
  }
  return names.sort();
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export async function publishApprovedArt(
  {
    dir = "art-drafts/approved",
    target,
    apply = false,
    serviceKey,
    keys = libraryKeys,
    fetcher = fetch,
    list = listPngs,
    read = (path) => Deno.readFile(path),
    log = console.log,
  }: Options = {},
) {
  if (apply && !target) throw new Error("--apply needs an explicit --target");
  const origin = target ? checkTarget(target) : null;
  if (origin && !serviceKey) {
    throw new Error("Set SUPABASE_SERVICE_ROLE_KEY for --target");
  }
  const headers = {
    apikey: serviceKey ?? "",
    Authorization: "Bearer " + (serviceKey ?? ""),
  };

  const decisions: Decision[] = [];
  const bytesByKey = new Map<string, Uint8Array>();
  for (const file of await list(dir)) {
    const key = file.slice(0, -".png".length);
    const skip = (reason: string) =>
      decisions.push({ key, file, action: "skip", reason });
    if (!KEY.test(key) || key.length > 64 || !keys.includes(key)) {
      skip("not a catalog key (name the file <key>.png)");
      continue;
    }
    try {
      bytesByKey.set(key, checkArtworkPng(await read(`${dir}/${file}`), SIZES));
      decisions.push({ key, file, action: "publish" });
    } catch (error) {
      skip((error as Error).message);
    }
  }

  // Never replace an existing override or overwrite another food's artwork.
  if (origin) {
    const wanted = decisions.filter((d) => d.action === "publish");
    if (wanted.length) {
      const res = await fetcher(
        `${origin}/rest/v1/food_catalog?select=key,artwork&key=in.(${
          wanted.map((d) => d.key).join(",")
        })`,
        { headers, redirect: "error", signal: AbortSignal.timeout(8000) },
      );
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error("Catalog read failed (" + res.status + ")");
      }
      const rows = await res.json() as {
        key: string;
        artwork: string | null;
      }[];
      const found = new Map(rows.map((r) => [r.key, r.artwork]));
      for (const d of wanted) {
        if (!found.has(d.key)) {
          Object.assign(d, { action: "skip", reason: "not in the catalog" });
        } else if (found.get(d.key)) {
          Object.assign(d, {
            action: "skip",
            reason: "already has artwork " + found.get(d.key),
          });
        }
      }
    }
  }

  const publish = decisions.filter((d) => d.action === "publish");
  log(
    `Approved drawings in ${dir}: ${decisions.length}. ` +
      `Ready to publish: ${publish.length}. Skipped: ${
        decisions.length - publish.length
      }.`,
  );
  for (const d of decisions) {
    log(
      `  ${d.action.padEnd(8)}${d.key}` + (d.reason ? `  (${d.reason})` : ""),
    );
  }
  if (!apply || !origin) {
    log(
      "Dry run: nothing uploaded. Apply with --target <origin> --apply.",
    );
    return { decisions, uploaded: [] as string[], sql: null };
  }

  const uploaded: string[] = [];
  for (const d of publish) {
    const path = artworkPath(d.key);
    const bytes = bytesByKey.get(d.key)!;
    const endpoint = `${origin}/storage/v1/object/food-art/${path}`;
    const up = await fetcher(endpoint, {
      method: "POST",
      headers: { ...headers, "Content-Type": "image/png", "x-upsert": "false" },
      body: new Uint8Array(bytes),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    await up.body?.cancel();
    if (!up.ok) {
      // An identical object from an interrupted run may be reused; a
      // different one is never replaced.
      if (up.status !== 400 && up.status !== 409) {
        throw new Error(`Upload failed for ${path} (${up.status})`);
      }
      const existing = await fetcher(endpoint, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      if (
        !existing.ok ||
        !sameBytes(new Uint8Array(await existing.arrayBuffer()), bytes)
      ) {
        throw new Error(`A different object already exists at ${path}`);
      }
    }
    uploaded.push(d.key);
    log(`  uploaded ${d.key} -> food-art/${path}`);
  }
  log(`Uploaded ${uploaded.length} of ${publish.length}.`);
  // The service role may only read food_catalog (20261213020000_food_catalog.sql),
  // so setting artwork is an operator step: review this SQL, then run it as the
  // database owner (SQL editor or `supabase db query --linked -f`).
  const sql = uploaded.length ? artworkSql(uploaded) : null;
  if (sql) log("Catalog update for the operator to review and run:\n" + sql);
  return { decisions, uploaded, sql };
}

/**
 * One atomic statement that points each uploaded food at its drawing, only
 * where artwork is still empty, and rolls back unless every row changed.
 */
export function artworkSql(keys: readonly string[]): string {
  if (!keys.length || keys.some((k) => !KEY.test(k) || k.length > 64)) {
    throw new Error("Invalid keys for the catalog update");
  }
  const rows = keys.map((k) => `      ('${k}', '${artworkPath(k)}')`).join(
    ",\n",
  );
  return [
    "do $publish$",
    "declare changed integer;",
    "begin",
    "  update public.food_catalog c set artwork = v.path",
    "  from (values",
    rows,
    "  ) as v(key, path)",
    "  where c.key = v.key and c.artwork is null;",
    "  get diagnostics changed = row_count;",
    `  if changed <> ${keys.length} then`,
    `    raise exception 'Expected ${keys.length} catalog rows, updated %', changed;`,
    "  end if;",
    "end",
    "$publish$;",
  ].join("\n");
}

if (import.meta.main) {
  let target: string | undefined;
  let dir: string | undefined;
  let apply = false;
  const args = [...Deno.args];
  while (args.length) {
    const arg = args.shift();
    if (arg === "--apply") apply = true;
    else if (arg === "--target" && args.length) target = args.shift();
    else if (arg === "--dir" && args.length) dir = args.shift();
    else {
      throw new Error(
        "Usage: publish-approved-art.ts [--dir art-drafts/approved] " +
          "[--target https://<ref>.supabase.co] [--apply]",
      );
    }
  }
  await publishApprovedArt({
    dir,
    target,
    apply,
    serviceKey: target ? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") : undefined,
  });
}
