// Aggregate-only accounting for paid food AI calls. A report never carries
// request bodies, images, food names, coordinates, addresses or provider text.
export type Operation = "classify" | "edit" | "review";

// ok: usable result. rejected: the model or a check said no. invalid: a reply
// arrived but was unusable. incomplete: truncated. terminal/transient: the
// provider returned an error that will or will not succeed on a later retry.
export type Outcome =
  | "ok"
  | "rejected"
  | "invalid"
  | "incomplete"
  | "terminal"
  | "transient";

// Token counts by modality. Reasoning and cached tokens are subsets of the
// output and input totals and are kept only for reconciliation.
export type TokenUsage = {
  inputText: number;
  inputImage: number;
  inputUnsplit: number;
  cachedInput: number;
  outputText: number;
  outputImage: number;
  reasoning: number;
};

export type UsageReport = {
  operation: Operation;
  model: string;
  promptVersion: number;
  outcome: Outcome;
  // null when the provider reported no usage: an unknown charge.
  usage: TokenUsage | null;
};

const MAX_TOKENS = 1_000_000_000;

function count(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 &&
      (value as number) <= MAX_TOKENS
    ? value as number
    : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const empty = (): TokenUsage => ({
  inputText: 0,
  inputImage: 0,
  inputUnsplit: 0,
  cachedInput: 0,
  outputText: 0,
  outputImage: 0,
  reasoning: 0,
});

/** Images API `usage`: input split by text and image, output is the picture. */
export function imagesUsage(raw: unknown): TokenUsage | null {
  const usage = record(raw);
  const input = count(usage?.input_tokens);
  const output = count(usage?.output_tokens);
  if (input === null || output === null) return null;
  const result = empty();
  const inDetails = record(usage?.input_tokens_details);
  const text = count(inDetails?.text_tokens);
  const image = count(inDetails?.image_tokens);
  if (text !== null && image !== null && text + image <= input) {
    result.inputText = text;
    result.inputImage = image;
    result.inputUnsplit = input - text - image;
  } else {
    result.inputUnsplit = input;
  }
  const outDetails = record(usage?.output_tokens_details);
  const outText = count(outDetails?.text_tokens);
  const outImage = count(outDetails?.image_tokens);
  if (outText !== null && outImage !== null && outText + outImage === output) {
    result.outputText = outText;
    result.outputImage = outImage;
  } else {
    result.outputImage = output;
  }
  return result;
}

/**
 * Responses API `usage`. The provider does not split input by modality, so a
 * request with images reports its input as unsplit.
 */
export function responsesUsage(
  raw: unknown,
  input: "text" | "mixed",
): TokenUsage | null {
  const usage = record(raw);
  const inputTokens = count(usage?.input_tokens);
  const output = count(usage?.output_tokens);
  if (inputTokens === null || output === null) return null;
  const result = empty();
  if (input === "text") result.inputText = inputTokens;
  else result.inputUnsplit = inputTokens;
  result.outputText = output;
  const cached = count(record(usage?.input_tokens_details)?.cached_tokens);
  if (cached !== null && cached <= inputTokens) result.cachedInput = cached;
  const reasoning = count(
    record(usage?.output_tokens_details)?.reasoning_tokens,
  );
  if (reasoning !== null && reasoning <= output) result.reasoning = reasoning;
  return result;
}

// Codes worth naming in a log line or error. Anything else is "other".
const KNOWN_CODES = new Set([
  "insufficient_quota",
  "rate_limit_exceeded",
  "moderation_blocked",
  "content_policy_violation",
  "invalid_api_key",
  "unsupported_value",
  "unsupported_parameter",
  "invalid_value",
  "model_not_found",
]);
const MAX_ERROR_BODY = 8192;

// Read at most a few kilobytes and keep only error.code. The body itself is
// never logged, returned or stored.
async function errorCode(res: Response): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_ERROR_BODY) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
  if (size > MAX_ERROR_BODY) return null;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    const code = record(
      record(JSON.parse(new TextDecoder().decode(bytes)))
        ?.error,
    )?.code;
    return typeof code === "string" && KNOWN_CODES.has(code) ? code : null;
  } catch {
    return null;
  }
}

export type ProviderFailure = {
  status: number;
  // Allowlisted provider code or "other". Safe to log.
  code: string;
  terminal: boolean;
};

/**
 * Terminal: invalid credentials or permissions (401/403), exhausted billing
 * (429 insufficient_quota), moderation, unsupported settings and other
 * malformed requests (remaining 4xx). Transient: rate limits and any other
 * 429, 408, 409 and 5xx. The queue owns the single retry; nothing here retries.
 */
export async function providerFailure(res: Response): Promise<ProviderFailure> {
  const code = await errorCode(res) ?? "other";
  const status = res.status;
  const terminal = status === 429
    ? code === "insufficient_quota"
    : status < 500 && ![408, 409].includes(status);
  return { status, code, terminal };
}
