import * as z from 'zod'

/**
 * Zod env schema for download-worker runtime knobs. Sibling block to
 * `slskdEnvSchema` in client/slskd.client.ts (which owns the connection vars).
 */
export const workerEnvSchema = z.object({
  SLSK_ENABLED: z.preprocess(v => String(v).toLowerCase() === 'true', z.boolean()).default(false),
  // Hard cap at 2: slskd 0.22.4 crashes under parallelism 3 (observed 2026-05-24).
  // Values above 2 are clamped (not rejected) so a stale env never crashes the worker.
  SLSK_TRACK_PARALLELISM: z.coerce.number().int().min(1).default(2).transform(v => Math.min(v, 2)),
  SLSK_TRANSFER_POLL_MS: z.coerce.number().int().min(1000).max(60_000).default(5000),
  SLSK_STALL_THRESHOLD_MS: z.coerce.number().int().min(5000).max(300_000).default(30_000),
  SLSK_SEARCH_TIMEOUT_MS: z.coerce.number().int().min(5000).max(60_000).default(15_000),
  SLSK_SEARCH_POLL_MS: z.coerce.number().int().min(500).max(10_000).default(2000),
  SLSK_DOWNLOADS_ROOT: z.string().default('/app/downloads'),
})

export type WorkerEnv = z.infer<typeof workerEnvSchema>
