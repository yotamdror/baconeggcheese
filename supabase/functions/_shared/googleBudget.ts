// Shared spend guard (G2). One reservation in Postgres immediately before
// each outbound Google fetch. The phone never names a SKU or an allowance:
// the handler's code does, and the database owns modes, caps and counters.
// Reservations are never refunded and denied calls are never retried.
import type { Service } from "./foodCatalog.ts";
import type { Operation, Sku } from "./googleMeter.ts";

export type Reservation =
  | { allowed: true; mode: "observe" | "enforce" }
  | {
    allowed: false;
    code: "budget_exhausted" | "disabled" | "not_configured";
    retryAfter: number | null;
  };

export type Reserve = (sku: Sku, operation: Operation) => Promise<Reservation>;

// Throws GoogleDenied when the call must not be dispatched.
export type Guard = (sku: Sku, operation: Operation) => Promise<void>;

// Operations shipped apps already use. They were never guarded, so if the
// guard itself is unreachable they keep working (observe mode) unless
// GOOGLE_GUARD_FAIL_CLOSED=1. Every other operation fails closed.
export const LEGACY_OPERATIONS: ReadonlySet<Operation> = new Set([
  "food_search",
  "directions_legacy",
  "maps_legacy",
  "geocode",
]);

export class GoogleDenied extends Error {
  constructor(
    readonly status: 429 | 503,
    readonly code: "budget_exhausted" | "disabled" | "guard_unavailable",
    readonly retryAfter = 60,
  ) {
    super(code);
  }
}

export function parseReservation(value: unknown): Reservation {
  const r = value as Record<string, unknown> | null;
  if (r?.allowed === true && (r.mode === "observe" || r.mode === "enforce")) {
    return { allowed: true, mode: r.mode };
  }
  if (
    r?.allowed === false &&
    (r.code === "budget_exhausted" || r.code === "disabled" ||
      r.code === "not_configured")
  ) {
    const seconds = Number(r.retry_after);
    return {
      allowed: false,
      code: r.code,
      retryAfter: r.retry_after != null && Number.isFinite(seconds) &&
          seconds > 0
        ? Math.ceil(seconds)
        : null,
    };
  }
  throw new Error("Malformed reservation");
}

export const reserveVia = (db: Service): Reserve => async (sku, operation) =>
  parseReservation(
    await db.rpc("google_reserve", { p_sku: sku, p_operation: operation }),
  );

// Per isolate. A SKU last reported as enforced (or denied) fails closed if
// the guard later becomes unreachable, even on a legacy path.
export function createGuard(
  { reserve, failClosed = false }: { reserve?: Reserve; failClosed?: boolean },
): Guard {
  const strict = new Set<Sku>();
  return async (sku, operation) => {
    let result: Reservation | null = null;
    try {
      result = reserve ? await reserve(sku, operation) : null;
    } catch {
      result = null;
    }
    if (!result) {
      if (failClosed || strict.has(sku) || !LEGACY_OPERATIONS.has(operation)) {
        throw new GoogleDenied(503, "guard_unavailable");
      }
      console.warn("Google budget guard unavailable; legacy call allowed");
      return;
    }
    if (result.allowed) {
      if (result.mode === "enforce") strict.add(sku);
      else strict.delete(sku);
      return;
    }
    strict.add(sku);
    if (result.code === "budget_exhausted") {
      throw new GoogleDenied(429, "budget_exhausted", result.retryAfter ?? 60);
    }
    throw new GoogleDenied(
      503,
      result.code === "disabled" ? "disabled" : "guard_unavailable",
    );
  };
}

// Without a configured guard only legacy operations may run.
export const unguarded: Guard = (_sku, operation) =>
  LEGACY_OPERATIONS.has(operation)
    ? Promise.resolve()
    : Promise.reject(new GoogleDenied(503, "guard_unavailable"));
