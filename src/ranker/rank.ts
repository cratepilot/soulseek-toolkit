/**
 * The main ranker.
 *
 * Pure function over `(TrackInput, SlskdResponse[])`. Returns the FULL ranked list
 * (not just a winner) plus an optional `skip` reason — both the download
 * orchestrator (parallel-trigger logic) and UI inspectors ("other candidates"
 * views) read the full list.
 *
 * Purity contract: zero side effects. No DB client, no network call, no
 * filesystem write, no clock read, no RNG, no logging.
 *
 * Owner gating lives at the orchestrator entry, NOT inside this pure function.
 * A non-owner caller who somehow obtained a `TrackInput` and responses can still
 * call `rank()` — the boundary is upstream.
 */
import type {SlskdFile, SlskdResponse} from '../client/types.js'
import type {Candidate, RankerConfig, RankResult, RawCandidate, Tier, TrackInput} from './types.js'
import {DEFAULT_RANKER_CONFIG, TIERS} from './types.js'
import {passesFilter} from './filter.js'

/** Map a raw slskd file (plus its surfacing peer) to a `RawCandidate`. */
function toRawCandidate(peer: string, file: SlskdFile): RawCandidate {
  return {
    peer,
    filename: file.filename,
    sizeBytes: file.size,
    fileLengthSeconds: file.length,
    bitrateKbps: file.bitRate,
  }
}

/**
 * Classify a single file into one of the 5 tiers, or return `null` for files
 * that fall outside the tier set.
 *
 * Mapping (thresholds from `config`, defaults in parentheses):
 * - `.flac`        -> `'flac'`
 * - `.wav`         -> `'wav'`
 * - `.aiff` / `.aif` -> `'aiff'`
 * - `.mp3` with `bitRate >= mp3HighKbps` (320)                    -> `'mp3-320-plus'`
 * - `.mp3` with `bitRate >= mp3FloorKbps && < mp3HighKbps` (192)  -> `'mp3-192-plus'`
 *
 * Returns `null` for files below the MP3 floor OR for any format not in the
 * 5-tier set (OGG, M4A, ALAC, APE, DSF, WMA, …). This is pure classification —
 * `RankerConfig.enabledTiers` policy is applied by `rank()`, not here.
 *
 * `null` is consumed by `rank()` to drop the file from `ranked` entirely.
 */
export function tierFor(file: SlskdFile, config: RankerConfig = DEFAULT_RANKER_CONFIG): Tier | null {
  const ext = file.filename.toLowerCase().split('.').pop() ?? ''
  switch (ext) {
    case 'flac':
      return 'flac'
    case 'wav':
      return 'wav'
    case 'aiff':
    case 'aif':
      return 'aiff'
    case 'mp3': {
      const br = file.bitRate
      if (br === undefined) return null
      if (br >= config.mp3HighKbps) return 'mp3-320-plus'
      if (br >= config.mp3FloorKbps) return 'mp3-192-plus'
      return null
    }
    default:
      return null
  }
}

/**
 * Rank every viable file across the given peer responses for `track`.
 *
 * Pipeline:
 * 1. Flatten `responses` into `(peer, file)` pairs preserving slskd's natural order.
 * 2. Apply `passesFilter` per pair. Track whether any name-matched pair was rejected
 *    for `length_mismatch` (drives the empty-`ranked` skip reason).
 * 3. Classify each survivor via `tierFor`; drop files whose tier is `null` or not
 *    in `config.enabledTiers`.
 * 4. Sort by:
 *    a. Tier priority via `TIERS.indexOf(tier)` ascending (FLAC first)
 *    b. Length delta ascending — only when `track.lengthMs !== null`
 *    c. Original slskd index ascending (stable tie-break preserves slskd order)
 * 5. Materialise `Candidate[]` with 1-based ranks.
 * 6. Build the additive `rejected` bucket: every flattened `(peer, file)` pair whose
 *    originalIndex did NOT make it into `ranked`, in slskd order (name-mismatch,
 *    length-mismatch, below-floor, disabled-tier, and arbitrary formats — literally
 *    everything in `resp.files` not selected). Build `locked` by flattening each
 *    `resp.lockedFiles[]` in response order (never filtered/tiered). Both are
 *    always present (possibly empty). `ranked` is UNCHANGED by this step.
 *
 * Skip-reason precedence when `ranked` is empty:
 * - `skip = 'length_mismatch'` when at least one name-matched file was rejected
 *   for length (treated by consumers as a manual-review hint).
 * - `skip = 'no_quality_match'` otherwise (no name match, no allowed format, or
 *   no responses at all).
 *
 * When `ranked` is non-empty, `skip` is OMITTED from the result (not set to
 * `undefined`) per `exactOptionalPropertyTypes`.
 *
 * @example
 * // Mixed-format peer response, FLAC + WAV + AIFF + MP3@320 + MP3@192 + MP3@128
 * const r = rank(track, responses)
 * r.ranked.map(c => c.tier)
 * // => ['flac','wav','aiff','mp3-320-plus','mp3-192-plus']  // 128 kbps excluded
 */
export function rank(
  track: TrackInput,
  responses: SlskdResponse[],
  config: RankerConfig = DEFAULT_RANKER_CONFIG,
): RankResult {
  // --- Step 1: flatten preserving slskd order ---
  const pairs: Array<{peer: string; file: SlskdFile; originalIndex: number}> = []
  let idx = 0
  for (const resp of responses) {
    for (const file of resp.files) {
      pairs.push({peer: resp.username, file, originalIndex: idx})
      idx += 1
    }
  }

  // --- Step 2: apply filter, remember any name-matched-but-length-rejected case ---
  const survivors: Array<{peer: string; file: SlskdFile; originalIndex: number}> = []
  let sawNameMatchButLengthFail = false
  for (const p of pairs) {
    const outcome = passesFilter(track, p.file, config)
    if (outcome.pass) {
      survivors.push(p)
    } else if (outcome.failure === 'length_mismatch') {
      sawNameMatchButLengthFail = true
    }
  }

  // --- Step 3: tier classification; drop nulls + disabled tiers ---
  const classified: Array<{peer: string; file: SlskdFile; originalIndex: number; tier: Tier}> = []
  for (const s of survivors) {
    const tier = tierFor(s.file, config)
    if (tier !== null && config.enabledTiers.includes(tier)) {
      classified.push({...s, tier})
    }
  }

  // --- Step 4: sort by (tier, lengthDelta, originalIndex) ---
  const lengthMs = track.lengthMs
  classified.sort((a, b) => {
    const tierDiff = TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier)
    if (tierDiff !== 0) return tierDiff
    if (lengthMs !== null) {
      const da = a.file.length !== undefined
        ? Math.abs(a.file.length * 1000 - lengthMs)
        : Number.POSITIVE_INFINITY
      const db = b.file.length !== undefined
        ? Math.abs(b.file.length * 1000 - lengthMs)
        : Number.POSITIVE_INFINITY
      if (da !== db) return da - db
    }
    return a.originalIndex - b.originalIndex
  })

  // --- Step 5: materialise Candidate[] with 1-based ranks ---
  const ranked: Candidate[] = classified.map((c, i) => ({
    peer: c.peer,
    filename: c.file.filename,
    sizeBytes: c.file.size,
    fileLengthSeconds: c.file.length,
    bitrateKbps: c.file.bitRate,
    tier: c.tier,
    rank: i + 1,
    lengthDeltaMs: (lengthMs !== null && c.file.length !== undefined)
      ? Math.abs(c.file.length * 1000 - lengthMs)
      : undefined,
  }))

  // --- Step 6: build additive buckets (ranked is untouched) ---
  // Files that made it into `ranked` are exactly the `classified` survivors.
  const rankedIndices = new Set(classified.map((c) => c.originalIndex))
  const rejected: RawCandidate[] = []
  for (const p of pairs) {
    if (!rankedIndices.has(p.originalIndex)) {
      rejected.push(toRawCandidate(p.peer, p.file))
    }
  }
  const locked: RawCandidate[] = []
  for (const resp of responses) {
    for (const file of resp.lockedFiles ?? []) {
      locked.push(toRawCandidate(resp.username, file))
    }
  }

  // --- Step 7: decide skip ---
  if (ranked.length > 0) {
    return {ranked, rejected, locked}
  }
  if (sawNameMatchButLengthFail) {
    return {ranked: [], rejected, locked, skip: 'length_mismatch'}
  }
  return {ranked: [], rejected, locked, skip: 'no_quality_match'}
}
