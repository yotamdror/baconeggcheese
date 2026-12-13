import { timingSafeEqual } from "node:crypto";
import type { Service } from "../_shared/foodCatalog.ts";
import type { UsageReport } from "../_shared/foodUsage.ts";
import { generateArtwork, NonRetryableError } from "./art.ts";

const refs = ["dumplings-loose.png", "bagel.png", "bec.png", "pizza.png"];
interface WorkerOptions {
  db: Service;
  secret: string;
  apiKey: string;
  imageModel: string;
  reviewModel: string;
  generate?: typeof generateArtwork;
}

type Job = {
  key: string;
  lease: string;
  version: number;
  prompt: string;
  attempt: number;
  // Reviewed catalog subject. NULL or absent (older database): use the key.
  subject?: string | null;
};

// The drawing subject comes from the canonical catalog row, never from an
// alias or the request. The same subject drives the edit and the review.
function subject(job: Job) {
  return typeof job.subject === "string" && job.subject
    ? job.subject
    : job.key.replaceAll("-", " ");
}

function authorized(req: Request, secret: string) {
  if (secret.length < 32) return false;
  const encoder = new TextEncoder();
  const provided = encoder.encode(
    req.headers.get("x-food-worker-secret") ?? "",
  );
  const expected = encoder.encode(secret);
  return provided.length === expected.length &&
    timingSafeEqual(provided, expected);
}

// One job per scheduled invocation. The request body cannot select a dish,
// model, file path, or prompt. Leases are issued exclusively by Postgres.
export function createWorker(
  { db, secret, apiKey, imageModel, reviewModel, generate = generateArtwork }:
    WorkerOptions,
) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST" || !authorized(req, secret)) {
      return new Response(null, { status: 403 });
    }
    if (!apiKey || !imageModel || !reviewModel) {
      return new Response(null, { status: 503 });
    }
    try {
      const job = await db.rpc<Job | null>("food_art_claim");
      if (!job) return new Response(null, { status: 204 });
      let path: string | null = null;
      let retry = false;
      try {
        const deadline = AbortSignal.timeout(115000);
        const references = await Promise.all(
          refs.map((name) => db.reference(name)),
        );
        const usage: UsageReport[] = [];
        let bytes: Uint8Array;
        try {
          bytes = await generate({
            dish: subject(job),
            prompt: job.prompt,
            promptVersion: job.version,
            references,
            apiKey,
            imageModel,
            reviewModel,
            signal: deadline,
            onUsage: (report) => usage.push(report),
          });
        } finally {
          // Record before upload or finish can fail. Best effort, never retried.
          await Promise.all(usage.map((report) => db.recordUsage(report)));
        }
        const target = "v" + job.version + "/" + job.key + "/" + job.lease +
          ".png";
        await db.upload(target, bytes);
        path = target;
      } catch (error) {
        retry = !(error instanceof NonRetryableError);
        // Terminal messages are fixed strings with an allowlisted provider code.
        console.warn("Artwork unavailable", {
          attempt: job.attempt,
          retry: retry && job.attempt < 2,
          reason: retry ? "transient" : (error as Error).message,
        });
      }
      // Do not retry payment in this invocation if the final database response
      // is lost. The next scheduled claim recovers abandoned leases.
      const finished = await db.rpc<boolean>("food_art_finish", {
        p_key: job.key,
        p_lease: job.lease,
        p_path: path,
        p_retry: retry,
      });
      if (!finished) return new Response(null, { status: 409 });
      return Response.json({
        status: path
          ? "ready"
          : retry && job.attempt < 2
          ? "retry"
          : "fallback",
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
