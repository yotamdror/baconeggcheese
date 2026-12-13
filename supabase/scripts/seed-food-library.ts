// Seed the shared starter library through the normal queue. Server-only: run
// from a trusted shell and keep the service key off iOS. Dry run by default.
//
//   deno run supabase/scripts/seed-food-library.ts
//     Offline dry run against the catalog a fresh project gets from migrations.
//   deno run --allow-env=SUPABASE_SERVICE_ROLE_KEY --allow-net \
//     supabase/scripts/seed-food-library.ts --target https://<ref>.supabase.co
//     Dry run against that project's catalog and queue (read-only).
//   ... --target https://<ref>.supabase.co --apply
//     Submits each remaining key through food_art_request_editorial, which
//     admits jobs only within the editorial allocation and the global caps
//     (both zero by default). The worker draws them; this tool calls no model.
//
// Input is the reviewed manifest of canonical keys (food-library.json). The
// tool skips bundled originals, editorial overrides, ready or outstanding jobs
// and terminal failures, resumes from the project's state on every run and
// never duplicates a job when a manifest is replayed.
import manifestJson from "./food-library.json" with { type: "json" };
import { createService } from "../functions/_shared/foodCatalog.ts";
import { validKey } from "../functions/food-catalog/resolve.ts";

export type Manifest = { reviewed: string; keys: string[] };
type Status = "none" | "queued" | "processing" | "ready" | "fallback";
export type FoodState = {
  key: string;
  catalog: boolean;
  override: boolean;
  status: Status;
  attempt: number;
};
export type LibraryState = {
  foods: FoodState[];
  limits: {
    art_daily: number;
    art_monthly: number | null;
    editorial_daily: number;
    editorial_monthly: number;
  } | null;
  used: {
    art_today: number;
    editorial_today: number;
    art_month: number;
    editorial_month: number;
    queued: number;
  } | null;
};
export type Plan = {
  submit: string[];
  skip: { key: string; reason: string }[];
};

// Bundled in the app; the catalog never queues them.
export const ORIGINALS = new Set(["bec", "bagel", "pizza"]);
// docs/lower-costs/art.md: provisional planning figure per claim, including
// references and the visual review. Not a measured price.
export const USD_PER_CLAIM = 0.10;
// GPT Image 2.5 Flare, medium 1024² PNG: about 439 output tokens at $30 per
// million (checked 13 December 2026). Output only: a lower bound per edit.
export const FLARE_OUTPUT_USD_PER_EDIT = 439 * 30 / 1_000_000;
// art.md's proposed operating default, used when no project is read.
export const PLANNING_CLAIMS_PER_DAY = 5;

const STATUSES = new Set(["none", "queued", "processing", "ready", "fallback"]);
const usd = (value: number) => "$" + value.toFixed(2);

export function parseManifest(value: unknown): Manifest {
  const manifest = value as Manifest;
  const keys = manifest?.keys;
  if (
    !Array.isArray(keys) || keys.length < 1 || keys.length > 200 ||
    !keys.every(validKey) || new Set(keys).size !== keys.length ||
    typeof manifest.reviewed !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(manifest.reviewed)
  ) {
    throw new Error(
      "Invalid manifest: unique canonical keys and a review date",
    );
  }
  return { reviewed: manifest.reviewed, keys };
}

/** The catalog a fresh project has after migrations: only dumplings has an override. */
export function freshState(keys: string[]): LibraryState {
  return {
    foods: keys.map((key) => ({
      key,
      catalog: true,
      override: key === "dumplings",
      status: "none",
      attempt: 0,
    })),
    limits: null,
    used: null,
  };
}

function parseState(value: unknown, keys: string[]): LibraryState {
  const state = value as LibraryState;
  const foods = state?.foods;
  if (
    !Array.isArray(foods) || foods.length !== keys.length ||
    !foods.every((food, i) =>
      food?.key === keys[i] && typeof food.catalog === "boolean" &&
      typeof food.override === "boolean" && STATUSES.has(food.status)
    )
  ) throw new Error("Unexpected catalog state from target");
  return state;
}

export function planSeed(state: LibraryState): Plan {
  const unknown = state.foods.filter((food) => !food.catalog);
  if (unknown.length) {
    throw new Error(
      "Not in the catalog: " + unknown.map((food) => food.key).join(", ") +
        ". Apply 20261213050000_food_library.sql first.",
    );
  }
  const plan: Plan = { submit: [], skip: [] };
  for (const food of state.foods) {
    const reason = ORIGINALS.has(food.key)
      ? "bundled original"
      : food.override
      ? "editorial override"
      : food.status === "ready"
      ? "ready"
      : food.status === "queued" || food.status === "processing"
      ? "outstanding job (" + food.status + ")"
      : food.status === "fallback"
      ? "terminal failure: operator decision"
      : null;
    if (reason) plan.skip.push({ key: food.key, reason });
    else plan.submit.push(food.key);
  }
  return plan;
}

// Room for editorial admissions right now: the editorial allocation and the
// global caps, with queued jobs reserving claims as admission does.
function roomToday(state: LibraryState) {
  const { limits, used } = state;
  if (!limits || !used) return null;
  return Math.max(
    0,
    Math.min(
      limits.editorial_daily - used.editorial_today,
      limits.editorial_monthly - used.editorial_month,
      limits.art_daily - used.art_today - used.queued,
      limits.art_monthly === null
        ? Infinity
        : limits.art_monthly - used.art_month - used.queued,
    ),
  );
}

export function describe(
  manifest: Manifest,
  state: LibraryState,
  plan: Plan,
  source: string,
): string[] {
  const n = plan.submit.length;
  const skipped = new Map(plan.skip.map(({ key, reason }) => [key, reason]));
  const lines = [
    `Food library seed · manifest reviewed ${manifest.reviewed} · ${manifest.keys.length} keys`,
    `State: ${source}`,
    ...manifest.keys.map((key) =>
      skipped.has(key)
        ? `  skip  ${key.padEnd(24)}${skipped.get(key)}`
        : `  draw  ${key}`
    ),
    `${n} to draw, ${plan.skip.length} skipped.`,
    `Expected calls: ${n} claims = ${n} image edits + up to ${n} reviews on first-pass success;`,
    `  at most ${2 * n} claims (${2 * n} edits, ${
      2 * n
    } reviews) if every job uses its one queue retry.`,
    `Budget at the provisional ${usd(USD_PER_CLAIM)}/claim: ${
      usd(n * USD_PER_CLAIM)
    } expected, ${usd(2 * n * USD_PER_CLAIM)} at most.`,
    `GPT Image 2.5 Flare output alone (439 tokens at $30/M): $${
      FLARE_OUTPUT_USD_PER_EDIT.toFixed(5)
    }/edit, ${usd(n * FLARE_OUTPUT_USD_PER_EDIT)} expected, ${
      usd(2 * n * FLARE_OUTPUT_USD_PER_EDIT)
    } at most.`,
    `  Reference and prompt input, reviews, classification, Google and hosting are extra.`,
  ];
  const perDay = state.limits
    ? state.limits.art_daily
    : PLANNING_CLAIMS_PER_DAY;
  lines.push(
    perDay > 0
      ? `At ${perDay} claims/day: at least ${
        Math.ceil(n / perDay)
      } days, up to ${
        Math.ceil(2 * n / perDay)
      } days (claims are shared with phones).`
      : "Global daily art limit is 0: nothing can be claimed.",
  );
  const room = roomToday(state);
  if (room !== null) {
    lines.push(`Editorial room right now: ${Math.min(room, n)} of ${n}.`);
  }
  return lines;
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

type Options = {
  manifest?: Manifest;
  target?: string;
  apply?: boolean;
  serviceKey?: string;
  fetcher?: typeof fetch;
  log?: (line: string) => void;
};

export async function seedFoodLibrary(
  {
    manifest = parseManifest(manifestJson),
    target,
    apply = false,
    serviceKey,
    fetcher = fetch,
    log = console.log,
  }: Options = {},
) {
  if (apply && !target) throw new Error("--apply needs an explicit --target");
  let state = freshState(manifest.keys);
  let source =
    "fresh catalog after migrations (offline; --target reads a project)";
  let db: ReturnType<typeof createService> | null = null;
  if (target) {
    const origin = checkTarget(target);
    if (!serviceKey) {
      throw new Error("Set SUPABASE_SERVICE_ROLE_KEY for --target");
    }
    db = createService(origin, serviceKey, fetcher);
    state = parseState(
      await db.rpc("food_library_state", { p_keys: manifest.keys }),
      manifest.keys,
    );
    source = origin + (apply ? " (apply)" : " (dry run, read-only)");
  }
  const plan = planSeed(state);
  for (const line of describe(manifest, state, plan, source)) log(line);

  const results: { key: string; status: string }[] = [];
  if (!apply || !db) {
    log("Dry run: nothing submitted. Apply with --target <origin> --apply.");
    return { plan, results };
  }
  for (const key of plan.submit) {
    const art = await db.rpc<{ status: string } | null>(
      "food_art_request_editorial",
      { p_key: key },
    );
    const status = typeof art?.status === "string" ? art.status : "unknown";
    results.push({ key, status });
    log(`  ${status.padEnd(10)}${key}`);
    // Limits are global, so the rest of today's keys would be refused too.
    if (status === "limited" || status === "unknown") break;
  }
  const queued = results.filter((r) => r.status === "queued").length;
  log(
    `Submitted ${queued} of ${plan.submit.length}. ` +
      (queued < plan.submit.length
        ? "Run again after the allocation resets to resume."
        : "All remaining keys are queued."),
  );
  return { plan, results };
}

if (import.meta.main) {
  let target: string | undefined;
  let apply = false;
  const args = [...Deno.args];
  while (args.length) {
    const arg = args.shift();
    if (arg === "--apply") apply = true;
    else if (arg === "--target" && args.length) target = args.shift();
    else {
      throw new Error(
        "Usage: seed-food-library.ts [--target https://<ref>.supabase.co] [--apply]",
      );
    }
  }
  await seedFoodLibrary({
    target,
    apply,
    serviceKey: target ? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") : undefined,
  });
}
