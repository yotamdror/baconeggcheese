// Opt-in integration test against a DISPOSABLE local database. It rewrites
// caps and counters, so never point it at a real project.
//
//   KEEP_DB=1 supabase/tests/run-local.sh          # prints the URL
//   LOCAL_TEST_DATABASE_URL='postgresql://postgres@/postgres?host=/tmp/bec-pg.X&port=5NNNN' \
//     deno test -A supabase/functions/_shared/googleBudget_db_test.ts
//
// Skipped (not failed) when LOCAL_TEST_DATABASE_URL is unset or env access
// is not granted, as in the plain `deno test supabase/functions` run.
import assert from "node:assert/strict";
import { createGuard, parseReservation, type Reserve } from "./googleBudget.ts";
import { post, recorder } from "./testing.ts";
import { createPlacesHandler } from "../places-proxy/handler.ts";

const env = Deno.permissions.querySync?.({
  name: "env",
  variable: "LOCAL_TEST_DATABASE_URL",
});
const DATABASE_URL = env?.state === "granted"
  ? Deno.env.get("LOCAL_TEST_DATABASE_URL")
  : undefined;

// Loaded only when the test runs, so the default suite needs no npm fetch.
const POSTGRES = "npm:postgres@3.4.5";

interface Tx {
  <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
}
interface Sql extends Tx {
  begin<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  end(): Promise<void>;
}

// run-local.sh prints a socket URL (?host=/dir&port=N) that postgres.js
// does not parse; TCP URLs are passed through.
async function connect(max: number): Promise<Sql> {
  const { default: postgres } = await import(POSTGRES);
  const url = new URL(
    DATABASE_URL!.replace(
      /^postgres(ql)?:\/\/([^@/]*@)?\//,
      "http://$2localhost/",
    ),
  );
  const dir = url.searchParams.get("host");
  if (!dir?.startsWith("/")) return postgres(DATABASE_URL!, { max });
  return postgres({
    path: `${dir}/.s.PGSQL.${url.searchParams.get("port") ?? "5432"}`,
    user: decodeURIComponent(url.username) || "postgres",
    database: url.pathname.slice(1) || "postgres",
    max,
    onnotice: () => {},
  });
}

// The production RPC, called as the service role the way PostgREST does.
const reserveVia = (sql: Sql): Reserve => async (sku, operation) => {
  const [row] = await sql.begin((tx) =>
    tx`select set_config('role', 'service_role', true)`.then(() =>
      tx<
        { r: unknown }
      >`select public.google_reserve(${sku}, ${operation}) as r`
    )
  );
  return parseReservation(row.r);
};

const SKU = "places_text_enterprise";

Deno.test({
  name: "50 phones racing for the last 2 units cause exactly 2 Google calls",
  ignore: !DATABASE_URL,
  async fn() {
    const sql = await connect(60);
    const counters = async () => {
      const [row] = await sql<{ attempts: string; blocked: string }>`
        select coalesce(sum(attempts), 0) as attempts, coalesce(sum(blocked), 0) as blocked
        from public.google_budget_usage
        where sku = ${SKU} and period = 'day'
          and starts = (now() at time zone 'America/Los_Angeles')::date`;
      return { attempts: Number(row.attempts), blocked: Number(row.blocked) };
    };
    try {
      const before = await counters();
      await sql`update public.google_budget_skus
        set mode = 'enforce', daily_limit = ${
        before.attempts + 2
      }, monthly_limit = null
        where sku = ${SKU}`;

      let googleCalls = 0;
      const { fetcher } = recorder(async (url) => {
        if (new URL(url).hostname.endsWith("googleapis.com")) googleCalls++;
        await new Promise((r) => setTimeout(r, 20)); // Keep requests in flight.
        return Response.json({
          places: [{
            id: "1",
            displayName: { text: "Corner shop" },
            location: { latitude: 40.75, longitude: -73.98 },
            currentOpeningHours: { openNow: true },
          }],
        });
      });
      const handle = createPlacesHandler({
        googleKey: "test-google-key",
        supabaseUrl: "",
        usageKey: "",
        lookupFood: () => Promise.resolve(null),
        fetcher,
        guard: createGuard({ reserve: reserveVia(sql) }),
      });

      const responses = await Promise.all(
        Array.from(
          { length: 50 },
          () =>
            handle(
              post({ category: "bec", latitude: 40.75, longitude: -73.98 }),
            ),
        ),
      );
      const statuses = responses.map((r) => r.status).sort();
      const bodies = await Promise.all(responses.map((r) => r.json()));

      assert.equal(googleCalls, 2);
      assert.deepEqual(statuses, [
        ...Array(2).fill(200),
        ...Array(48).fill(429),
      ]);
      assert.equal(
        bodies.filter((b) => b.code === "budget_exhausted").length,
        48,
      );
      assert.deepEqual(await counters(), {
        attempts: before.attempts + 2,
        blocked: before.blocked + 48,
      });
    } finally {
      await sql`update public.google_budget_skus
        set mode = 'observe', daily_limit = null, monthly_limit = null
        where sku = ${SKU}`;
      await sql.end();
    }
  },
});

Deno.test({
  name: "marginal database latency of one reservation",
  ignore: !DATABASE_URL,
  async fn() {
    const sql = await connect(1);
    try {
      const time = async (fn: () => Promise<unknown>) => {
        const samples: number[] = [];
        for (let i = 0; i < 300; i++) {
          const start = performance.now();
          await fn();
          samples.push(performance.now() - start);
        }
        samples.sort((a, b) => a - b);
        return {
          median: samples[150],
          p95: samples[285],
        };
      };
      const reserve = reserveVia(sql);
      const asServiceRole = () =>
        sql.begin((tx) =>
          tx`select set_config('role', 'service_role', true)`.then(() =>
            tx`select 1`
          )
        );
      for (let i = 0; i < 20; i++) await asServiceRole(); // Warm up.
      const baseline = await time(asServiceRole);
      const reservation = await time(() =>
        reserve("places_text_pro", "geocode")
      );
      const fmt = (n: number) => n.toFixed(2) + " ms";
      console.log(
        `same transaction shape, 300 runs: baseline median ${
          fmt(baseline.median)
        } p95 ${fmt(baseline.p95)}; with google_reserve median ${
          fmt(reservation.median)
        } p95 ${fmt(reservation.p95)}; marginal median ${
          fmt(reservation.median - baseline.median)
        }`,
      );
      assert(reservation.median < 50, "a reservation should take milliseconds");
    } finally {
      await sql.end();
    }
  },
});
