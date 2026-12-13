// Opt-in race against a disposable database. Skipped unless
// LOCAL_TEST_DATABASE_URL is set and points at a local socket or loopback.
//
//   KEEP_DB=1 supabase/tests/run-local.sh food_art.sql   # prints the URL
//   LOCAL_TEST_DATABASE_URL='<url>' deno test --allow-env --allow-net \
//     --allow-read --allow-write --allow-sys supabase/tests/food_art_race_test.ts
//
// It commits settings and truncates the queue tables. Never use a real project.
import assert from "node:assert/strict";
import postgres from "npm:postgres@3.4.7";

const allowed = Deno.permissions.querySync({
  name: "env",
  variable: "LOCAL_TEST_DATABASE_URL",
}).state === "granted";
const raw = allowed ? Deno.env.get("LOCAL_TEST_DATABASE_URL") : undefined;

// libpq socket URLs (postgresql://user@/db?host=/dir&port=n) need a path.
function connect(url: string, max: number) {
  const parsed = new URL(url.replace("@/", "@localhost/"));
  const host = parsed.searchParams.get("host");
  const common = { max, onnotice: () => {}, idle_timeout: 5 };
  if (host?.startsWith("/")) {
    return postgres({
      ...common,
      path: `${host}/.s.PGSQL.${parsed.searchParams.get("port") ?? 5432}`,
      username: decodeURIComponent(parsed.username),
      database: parsed.pathname.slice(1),
    });
  }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
    throw new Error("Refusing a non-local database");
  }
  return postgres(url, common);
}

const phones = ["a".repeat(64), "b".repeat(64)];

Deno.test({
  name:
    "24 concurrent same-key adds from two phones create one job and one claim",
  ignore: !raw,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const sql = connect(raw!, 40);
    const gate = await sql.reserve();
    try {
      await sql`truncate public.food_art_jobs, public.food_art_usage,
        public.food_art_monthly, public.food_art_meter`;
      await sql`update public.food_art_settings set art_daily_limit = 2,
        art_per_requester = 1, art_monthly_limit = 2, editorial_daily_limit = 0,
        editorial_monthly_limit = 0 where id = 1`;

      // Hold a gate so every session queues on the settings lock together.
      await gate`select pg_advisory_lock(4242)`;
      const call = <T>(body: (tx: postgres.TransactionSql) => Promise<T>) =>
        sql.begin(async (tx) => {
          await tx`set local role service_role`;
          await tx`select pg_advisory_xact_lock_shared(4242)`;
          return body(tx);
        });
      const adds = Array.from(
        { length: 24 },
        (_, i) =>
          call((tx) =>
            tx`select public.food_art_request('ramen', ${phones[i % 2]}) as art`
              .then(([row]) => row.art.status as string)
          ),
      );
      const waiting = async () =>
        Number(
          (await gate`select count(*) as n from pg_locks
            where locktype = 'advisory' and not granted`)[0].n,
        );
      for (let i = 0; i < 200 && await waiting() < 24; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(await waiting(), 24, "all sessions waiting at the gate");
      await gate`select pg_advisory_unlock(4242)`;
      const statuses = await Promise.all(adds);
      assert.deepEqual(new Set(statuses), new Set(["queued"]));

      const [jobs] =
        await sql`select count(*)::int as n from public.food_art_jobs`;
      assert.equal(jobs.n, 1);
      const [admitted] = await sql`select coalesce(sum(art), 0)::int as n
        from public.food_art_usage where requester <> ''`;
      assert.equal(admitted.n, 1, "one admission charged to one phone");

      // Eight workers race for the single job: one claim, one paid unit.
      await gate`select pg_advisory_lock(4242)`;
      const claims = Array.from(
        { length: 8 },
        () =>
          call((tx) =>
            tx`select public.food_art_claim() as job`.then(([row]) => row.job)
          ),
      );
      for (let i = 0; i < 200 && await waiting() < 8; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await gate`select pg_advisory_unlock(4242)`;
      const claimed = (await Promise.all(claims)).filter(Boolean);
      assert.equal(claimed.length, 1);
      const [job] = claimed;
      const path = `v${job.version}/ramen/${job.lease}.png`;
      const [done] = await sql`select public.food_art_finish('ramen',
        ${job.lease}::uuid, ${path}, false) as ok`;
      assert.equal(done.ok, true);

      // Every later add reuses the drawing. No new job, claim or unit.
      const later = await Promise.all(
        Array.from(
          { length: 24 },
          (_, i) =>
            call((tx) =>
              tx`select public.food_art_request('ramen', ${
                phones[i % 2]
              }) as art`.then(([row]) => row.art)
            ),
        ),
      );
      assert(later.every((art) => art.status === "ready" && art.path === path));
      const [units] = await sql`select
        (select art from public.food_art_usage where requester = '') as day,
        (select art from public.food_art_monthly) as month,
        (select count(*)::int from public.food_art_jobs) as jobs`;
      assert.deepEqual(units, { day: 1, month: 1, jobs: 1 });
    } finally {
      gate.release();
      await sql`update public.food_art_settings set art_daily_limit = 0,
        art_per_requester = 0, art_monthly_limit = null where id = 1`;
      await sql`truncate public.food_art_jobs, public.food_art_usage,
        public.food_art_monthly`;
      await sql.end();
    }
  },
});

Deno.test({
  name: "a daily cap holds under 12 concurrent adds for different foods",
  ignore: !raw,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const sql = connect(raw!, 16);
    try {
      await sql`truncate public.food_art_jobs, public.food_art_usage,
        public.food_art_monthly`;
      await sql`update public.food_art_settings set art_daily_limit = 3,
        art_per_requester = 1, editorial_daily_limit = 2,
        editorial_monthly_limit = 2 where id = 1`;
      const keys = [
        "ramen",
        "sushi",
        "taco",
        "pretzel",
        "falafel",
        "burrito",
        "croissant",
        "pancakes",
        "hot-dog",
        "cheesecake",
        "soft-serve",
        "fried-chicken",
      ];
      const results = await Promise.all(
        keys.map((key, i) =>
          sql.begin(async (tx) => {
            await tx`set local role service_role`;
            const [row] = i % 3 === 0
              ? await tx`select public.food_art_request_editorial(${key}) as art`
              : await tx`select public.food_art_request(${key},
                ${i.toString(16).padStart(64, "0")}) as art`;
            return row.art.status as string;
          })
        ),
      );
      assert.equal(results.filter((s) => s === "queued").length, 3);
      const [jobs] =
        await sql`select count(*)::int as n from public.food_art_jobs`;
      assert.equal(jobs.n, 3);
      const [editorial] = await sql`select coalesce(sum(editorial), 0)::int as n
        from public.food_art_usage`;
      assert(editorial.n <= 2);
    } finally {
      await sql`update public.food_art_settings set art_daily_limit = 0,
        art_per_requester = 0, editorial_daily_limit = 0,
        editorial_monthly_limit = 0 where id = 1`;
      await sql`truncate public.food_art_jobs, public.food_art_usage,
        public.food_art_monthly`;
      await sql.end();
    }
  },
});
