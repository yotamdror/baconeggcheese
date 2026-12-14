# free-food-art plan: $0 drawings (Codex first, Cloudflare for the rest)

Status: approved 13 December 2026 (review option A). Building on
`claude/free-food-art` from `main` at `7bc274c`.

Progress: step 1 done. Publish script and shared `checkArtworkPng` (6 tests).
`--apply` only uploads; it prints one atomic SQL update that an operator runs,
because the service role can only read `food_catalog`. On 13 December all 46
Codex drawings (owner-approved) were uploaded and the SQL applied: 47 of 50
foods have approved artwork (bec, bagel and pizza are bundled in the app).
Step 2 (Cloudflare) now covers only foods added later.

## Goal

Every catalog food, and every food a phone adds later, gets a drawing in the app's
style without spending money:

1. **Codex (ChatGPT plan)** draws the catalog in NYC popularity order
   (`docs/work/codex-food-art-brief.md`). The owner approves each one by eye.
2. **Cloudflare Workers AI, FLUX.2 [klein] 4B** (Apache 2.0, free daily
   allowance) draws whatever Codex did not, and new foods from phones,
   automatically through the existing queue. It uses approved drawings as
   style references, so it improves as the approved set grows.

The OpenAI path stays in the code but unused (`OPENAI_API_KEY` is set, credit is
$0, limits are 0).

## Findings this plan rests on (13 December 2026)

- Gemini API: image output "Not available" on the free tier. Hugging Face free
  credits reported ended. Pollinations: free tier is one model, JPEG with a logo.
- Cloudflare: 10,000 free Neurons a day, reset 00:00 UTC. FLUX.2 [klein] 4B is
  about 104 Neurons per 1024² image plus a little per reference, so about 50 a
  day with two references. FLUX.2 [klein] 9B is non-commercial: not usable.
- Probe (3 calls, about 450 Neurons): REST multipart to
  `/accounts/{id}/ai/run/@cf/black-forest-labs/flux-2-klein-4b` with `prompt`,
  `width`, `height`, `input_image_0..n`; reply JSON `result.image`, a base64
  **JPEG** 1024², no alpha. 4 to 6 s per image. Four references leaked toppings
  (pizza into ramen); two (dumplings, bagel) plus a dish description gave the
  right dish in a close style.

## Steps

### 1. Publish approved Codex drawings ($0, needed first)

`supabase/scripts/publish-approved-art.ts`: for each approved
`art-drafts/codex/<key>.png`, run the worker's own `verifyPng` rules (1024²
RGBA, transparent margin, not empty), upload to
`food-art/v1/<key>/approved.png` (no overwrite), then set
`food_catalog.artwork` for that key. Dry run by default; `--apply` and an
explicit target required, like `seed-food-library.ts`. Tests with fixtures.
Publishing is a production write: STOP and show the list before `--apply`.

### 2. Cloudflare prototype on this Mac ($0, no production)

A local script generates the same 3 to 5 foods several ways and the owner picks:

- **References:** dumplings plus one approved drawing of a similar shape (bowl,
  sandwich, pastry, handheld), against dumplings plus bagel.
- **Transparency:** FLUX returns JPEG on a background. Two ways to cut it out,
  both measured for CPU time (Supabase allows 2 s of CPU per request):
  a) ask for a flat pure green background and key it out (keeps the creamy
     paper-white inside the food); b) flood-fill near-white from the edges (risks
     leaking through the style's broken lines).
- **Pass the existing `verifyPng` rules** after the cut-out.

### 3. Cloudflare provider in `food-art-worker`

- `FOOD_ART_PROVIDER=cloudflare` selects it; secrets `CF_ACCOUNT_ID` and
  `CF_AI_TOKEN` (a separate Workers-AI-only token for production). OpenAI path
  unchanged.
- References: the prototype's winning rule, read from Storage.
- Errors: a Cloudflare daily-allowance or rate-limit reply is **transient**
  (requeue later), never terminal, so a food is not stuck on its wordmark
  because the day's free allowance ran out.
- Meter: every call recorded with `calls_without_usage` and a $0 rate card for
  the Cloudflare model, plus an estimated Neuron count.
- Daily ceiling: `art_daily_limit` set so generation plus review stays well
  under 10,000 Neurons (start at 20).
- Tests with fixtures for the request, JPEG decode, cut-out, error mapping.

### 4. Review step: A (owner's choice, 13 December)

A free Cloudflare vision model does the same four yes/no checks (correct food,
same style, clean composition, safe) as the OpenAI review. Its model license
gets checked and a probe run before it is wired in. Every generated drawing
still passes `checkArtworkPng` before it is published.

Plus a periodic manual audit: `supabase/scripts/export-recent-art.ts` copies
the drawings the worker published since a date into `art-drafts/audit/` for the
owner (or Codex) to look through, and a reviewed SQL snippet reverts a bad one
to its wordmark (clear the job's published path; the object stays immutable).

### 5. Docs and runbook

`supabase/FOOD_ART.md` (provider, references, limits, rollback) and a new
`docs/work/lower-costs-deploy.md` Part B for the Cloudflare pilot.

### 6. Deploy with stops

Secrets, deploy the worker, a 2-drawing pilot (STOP: owner reviews), then raise
the daily limit. Rollback is unchanged: set the limits to 0.

## Owner checks before step 3

- Cloudflare dashboard, Workers & Pages, Plans: the account must be on
  **Workers Free**. On Free, going over the allowance fails instead of billing.
  On Workers Paid it would bill $0.011 per 1,000 Neurons.
- Roll the Cloudflare token shown on screen earlier, if not done.

## Out of scope

iPhone app changes (none needed: drawings arrive through the catalog), phone-side
art requests (`art_per_requester` stays 0 until the owner decides), and the
OpenAI pilot.
