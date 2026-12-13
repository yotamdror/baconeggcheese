// Test helpers for the Google-backed handlers. No network, env or secrets.
import { createGuard, type Reservation } from "./googleBudget.ts";
import type { Operation, Sku } from "./googleMeter.ts";

export interface Call {
  url: string;
  init: RequestInit;
  headers: Headers;
  body: unknown;
}

// Records every outbound fetch. `respond` may return a Response or throw.
export function recorder(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: Call[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    let body: unknown = init.body;
    try {
      body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    } catch {
      // Keep the raw body.
    }
    calls.push({ url, init, headers: new Headers(init.headers), body });
    return await respond(url, init);
  };
  return { fetcher, calls };
}

export const isGoogle = (call: { url: string }) =>
  new URL(call.url).hostname.endsWith("googleapis.com");

// A fresh client address per call site keeps the burst filter out of the way.
export function post(
  body: unknown,
  headers: Record<string, string> = {},
  ip = crypto.randomUUID(),
) {
  return new Request("https://test.invalid", {
    method: "POST",
    headers: { "x-forwarded-for": ip, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// Captures everything written to the console while `fn` runs.
export async function captureConsole<T>(fn: () => Promise<T>) {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = methods.map((m) => console[m]);
  for (const m of methods) {
    console[m] = (...args: unknown[]) => {
      lines.push(
        args.map((a) =>
          a instanceof Error
            ? `${a.name}: ${a.message} ${a.stack}`
            : typeof a === "string"
            ? a
            : JSON.stringify(a)
        ).join(" "),
      );
    };
  }
  try {
    return { result: await fn(), lines };
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i]));
  }
}

// A fetch that never answers until its signal aborts (a provider timeout).
export function hang(_url: string, init: RequestInit) {
  return new Promise<Response>((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });
}

export const SECRET_BODY = JSON.stringify({
  error: {
    message:
      "API key AIzaSyFAKE-SECRET-0000 not valid for origin 40.7128,-74.0060 " +
      "query secret-dish-xyz route enc:SECRETPOLYLINE",
  },
});
export const SECRETS = [
  "AIzaSyFAKE-SECRET-0000",
  "40.7128",
  "secret-dish-xyz",
  "SECRETPOLYLINE",
  "test-google-key",
];

// Collects meter batches synchronously so tests can assert exact labels.
export function meterSpy() {
  const events: Record<string, string>[] = [];
  const meter = (batch: object[]) => {
    events.push(...batch as Record<string, string>[]);
    return Promise.resolve();
  };
  // [sku, operation, client, outcome] per event, for compact assertions.
  const summary = () =>
    events.map((e) => [e.sku, e.operation, e.client, e.outcome].join(" "));
  return { meter, events, summary };
}

export const METER_KEYS = [
  "client",
  "latency",
  "operation",
  "outcome",
  "sku",
  "status_class",
];

export const OBSERVE: Reservation = { allowed: true, mode: "observe" };
export const DISABLED: Reservation = {
  allowed: false,
  code: "disabled",
  retryAfter: null,
};
export const EXHAUSTED: Reservation = {
  allowed: false,
  code: "budget_exhausted",
  retryAfter: 3600,
};

// A guard over a fake google_reserve that records "sku operation" for
// every reservation, in order.
export function guardSpy(
  answer:
    | Reservation
    | ((sku: Sku, operation: Operation) => Reservation) = OBSERVE,
) {
  const reservations: string[] = [];
  const guard = createGuard({
    reserve: (sku, operation) => {
      reservations.push(`${sku} ${operation}`);
      return Promise.resolve(
        typeof answer === "function" ? answer(sku, operation) : answer,
      );
    },
  });
  return { guard, reservations };
}
